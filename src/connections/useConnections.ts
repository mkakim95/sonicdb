import { invokeCommand as invoke } from "../ipc/commands";
import { readonly, ref } from "vue";
import {
  connectionsAvailable,
  deleteConnection,
  duplicateConnection,
  listConnections,
  listDatabases,
  saveConnection,
  testConnection,
} from "./api";
import { useConnectionColors } from "./colors";
import { errorText } from "./errors";
import type {
  ConnectionDraft,
  ConnectionProfile,
  PasswordChange,
} from "./types";

export function useConnections() {
  const { colors, setColor, setColors } = useConnectionColors();
  const desktop = connectionsAvailable();
  const profiles = ref<ConnectionProfile[]>([]);
  const listError = ref("");
  const notice = ref("");
  const busy = ref(false);

  let loadRevision = 0;
  async function load() {
    if (!desktop) return;
    const version = ++loadRevision;
    try {
      const saved = await listConnections();
      if (version !== loadRevision) return;
      profiles.value = saved;
      listError.value = "";
    } catch (error) {
      if (version === loadRevision) listError.value = errorText(error);
    }
  }

  // The guard is synchronous, so even two calls in the same render tick
  // cannot start overlapping credential operations.
  async function run<T>(action: () => Promise<T>): Promise<T | undefined> {
    if (busy.value || !desktop) return;
    busy.value = true;
    try {
      return await action();
    } finally {
      busy.value = false;
    }
  }

  function save(
    draft: ConnectionDraft,
    password: PasswordChange,
    sshPassphrase?: PasswordChange,
  ) {
    return run(async () => {
      const result = await saveConnection(draft, password, sshPassphrase);
      profiles.value = [
        ...profiles.value.filter((item) => item.id !== result.profile.id),
        result.profile,
      ].sort((a, b) => a.name.localeCompare(b.name));
      notice.value =
        result.warning ?? "Connection profile saved. No SQL session is active.";
      return result;
    });
  }

  function test(
    draft: ConnectionDraft,
    password: PasswordChange,
    sshPassphrase?: PasswordChange,
    probeId?: string,
  ) {
    return run(() => testConnection(draft, password, sshPassphrase, probeId));
  }

  // On the same guard as save and test: listing databases opens a connection
  // and resolves a secret, so it must not overlap either of them.
  function databases(
    draft: ConnectionDraft,
    password: PasswordChange,
    sshPassphrase?: PasswordChange,
  ) {
    return run(() => listDatabases(draft, password, sshPassphrase));
  }

  /** A copy filed beside the original, for the tree's Duplicate. */
  async function duplicate(id: string) {
    try {
      return await run(async () => {
        const result = await duplicateConnection(id);
        profiles.value = [...profiles.value, result.profile].sort((a, b) =>
          a.name.localeCompare(b.name),
        );
        const color = colors.value[id];
        if (color) setColor(result.profile.id, color);
        notice.value = result.warning ?? `${result.profile.name} created.`;
        return result.profile;
      });
    } catch (error) {
      listError.value = errorText(error);
    }
  }

  async function moveToFolder(ids: string[], folder: string) {
    try {
      return await run(async () => {
        await invoke("set_connection_folder", { ids, folder });
        profiles.value = profiles.value.map((profile) =>
          ids.includes(profile.id) ? { ...profile, folder } : profile,
        );
        return true;
      });
    } catch (error) {
      listError.value = errorText(error);
      return false;
    }
  }

  async function remove(id: string) {
    try {
      await run(async () => {
        const result = await deleteConnection(id);
        profiles.value = profiles.value.filter((item) => item.id !== id);
        notice.value = result.warning ?? "Connection profile deleted.";
      });
    } catch (error) {
      listError.value = errorText(error);
    }
  }

  async function transfer(action: "import" | "export") {
    try {
      await run(async () => {
        listError.value = "";
        if (action === "export") {
          if (
            await invoke("export_connection_profiles", {
              colors: profiles.value.flatMap(({ id }) => {
                const color = colors.value[id];
                return color ? [{ id, color }] : [];
              }),
            })
          )
            notice.value = "Connection profiles exported without credentials.";
        } else {
          const imported = await invoke("import_connection_profiles");
          if (imported === null) return;
          setColors(imported);
          const count = imported.length;
          await load();
          notice.value = `Imported ${count} connection ${count === 1 ? "profile" : "profiles"}. Add any required credentials in Edit Connection.`;
        }
      });
    } catch (error) {
      listError.value = errorText(error);
    }
  }

  return {
    desktop,
    profiles,
    listError,
    notice,
    busy: readonly(busy),
    load,
    save,
    test,
    databases,
    duplicate,
    remove,
    moveToFolder,
    transfer,
  };
}
