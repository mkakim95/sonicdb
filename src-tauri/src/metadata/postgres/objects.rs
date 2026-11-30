use super::PostgresCatalog;
#[cfg(test)]
use crate::metadata::objects::{postgres_catalog::PgObject, ObjectIdentity};
use crate::{
    connections::model::Engine,
    metadata::{
        model::{MetadataKind, MetadataNode, NodeId},
        objects::{
            self, postgres_actions, postgres_catalog, postgres_definition, ObjectAction,
            ObjectGroup, ObjectScope, ObjectSql,
        },
        redshift,
    },
};

impl PostgresCatalog {
    fn object_database<'a>(&self, scope: &'a ObjectScope) -> Option<&'a str> {
        scope.database.as_deref()
    }

    /// One object group's members, read in the database the scope names; a
    /// server-level group such as roles reads from the profile's own database.
    pub(in crate::metadata) async fn object_children(
        &mut self,
        scope: &ObjectScope,
        group: ObjectGroup,
    ) -> Result<(Vec<MetadataNode>, bool), String> {
        let database = self.object_database(scope).map(str::to_string);
        let client = self.client(database.as_deref()).await?;
        postgres_catalog::children(client, scope, group).await
    }

    /// Resolve an object afresh, as the server sees it now.
    #[cfg(test)]
    pub(in crate::metadata) async fn object(
        &mut self,
        scope: &ObjectScope,
        identity: &ObjectIdentity,
    ) -> Result<PgObject, String> {
        let database = self.object_database(scope).map(str::to_string);
        let client = self.client(database.as_deref()).await?;
        postgres_catalog::resolve(client, scope, identity).await
    }

    /// The definition of one relation, key, index or object, read afresh in
    /// its own database. Containers and columns have none.
    pub async fn ddl(&mut self, id: &NodeId) -> Result<String, String> {
        if self.draft.engine == Engine::Redshift {
            return redshift::definition(self, id)
                .await
                .map(|definition| definition.sql);
        }
        let database = match id {
            NodeId::Relation { database, .. } | NodeId::Entry { database, .. } => database.clone(),
            NodeId::Object { scope, .. } => scope.database.clone(),
            _ => {
                return Err(
                    "Only a table, a view or a database object has a definition to show.".into(),
                )
            }
        };
        let client = self.client(database.as_deref()).await?;
        let object = postgres_catalog::resolve_node(client, id).await?;
        postgres_definition::read(client, &object).await
    }

    /// The definition of one node as a tab's worth of SQL, with the database
    /// whose console should open it and a title.
    pub(in crate::metadata) async fn object_definition(
        &mut self,
        id: &NodeId,
    ) -> Result<ObjectSql, String> {
        if self.draft.engine == Engine::Redshift {
            return redshift::definition(self, id).await;
        }
        let default_database = self.draft.database.clone();
        let database = match id {
            NodeId::Relation { database, .. } | NodeId::Entry { database, .. } => database.clone(),
            NodeId::Object { scope, .. } => scope.database.clone(),
            _ => {
                return Err(
                    "Only a table, a view or a database object has a definition to show.".into(),
                )
            }
        };
        let client = self.client(database.as_deref()).await?;
        let object = postgres_catalog::resolve_node(client, id).await?;
        let sql = postgres_definition::read(client, &object).await?;
        Ok(ObjectSql {
            sql,
            title: format!("{} DDL", object.identity().name),
            database: database.unwrap_or(default_database),
        })
    }

    /// The Create, Edit or Drop script for one node. Create names the owning
    /// group or container; Edit and Drop re-resolve the object first, so a
    /// renamed or dropped one is an error rather than a script for something
    /// else. Nothing here executes the script.
    pub(in crate::metadata) async fn object_sql(
        &mut self,
        id: &NodeId,
        action: ObjectAction,
        create_kind: Option<MetadataKind>,
    ) -> Result<ObjectSql, String> {
        if self.draft.engine == Engine::Redshift {
            return redshift::action(self, id, action, create_kind).await;
        }
        let default_database = self.draft.database.clone();
        if action == ObjectAction::Create {
            return objects::create_sql(
                &crate::connections::model::Engine::PostgreSql,
                id,
                create_kind,
                &default_database,
            );
        }
        let database = match id {
            NodeId::Relation { database, .. } | NodeId::Entry { database, .. } => database.clone(),
            NodeId::Object { scope, .. } => scope.database.clone(),
            _ => return Err("This node has no object to edit or drop.".into()),
        };
        let client = self.client(database.as_deref()).await?;
        let object = postgres_catalog::resolve_node(client, id).await?;
        let sql = match action {
            ObjectAction::Drop => postgres_actions::drop_sql(&object)?,
            _ => {
                let definition = postgres_definition::read_for_edit(client, &object).await?;
                postgres_actions::edit_definition(&object, &definition)?
            }
        };
        let identity = object.identity();
        Ok(ObjectSql {
            sql,
            title: postgres_actions::title(action, identity.kind, Some(&identity.name)),
            database: database.unwrap_or(default_database),
        })
    }
}
