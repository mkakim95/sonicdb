import {
  awsEndpoint,
  awsRegions,
  awsSettings,
  connectionPresets,
  databaseEndpointHostname,
  redshiftDataApiWarehouse,
  REDSHIFT_CONNECT_TIMEOUT_SECONDS,
  usesAwsDatabaseCredentials,
  usesIam,
  usesSecretsManager,
} from "./aws";
import { kubeFieldIssues } from "./kube";
import type {
  ConnectionDraft,
  ConnectionProfile,
  ConnectionPreset,
  Engine,
  PasswordChange,
  SshSettings,
  TlsMode,
} from "./types";

export type PasswordMode = PasswordChange["action"];

/// The port a fresh profile starts on. ClickHouse answers HTTP and HTTPS on
/// different ports, so the transport picks it rather than the user.
export function defaultPort(engine: Engine, tlsMode: TlsMode): number {
  if (engine === "postgresql") return 5432;
  if (engine === "redshift") return 5439;
  return tlsMode === "disable" ? 8123 : 8443;
}

/// What a connection is called when the user has not named it: `user@host`,
/// the name DataGrip and psql both use for the same thing.
export function derivedConnectionName(draft: ConnectionDraft): string {
  if (draft.redshiftDataApi) return redshiftDataApiWarehouse(draft);
  const host = draft.host.trim();
  const username = draft.username.trim();
  if (!host) return "";
  return username ? `${username}@${host}` : host;
}

/// The name a save would carry. A name the user typed is sent exactly as
/// typed — Rust validates it, and trimming here would hide what it refuses.
export function connectionName(draft: ConnectionDraft): string {
  return draft.name.trim() ? draft.name : derivedConnectionName(draft);
}

export function emptyDraft(preset: ConnectionPreset | Engine): ConnectionDraft {
  const choice = connectionPresets.find((item) => item.preset === preset);
  const engine: Engine = choice?.engine ?? "redshift";
  const service =
    preset === "redshift"
      ? "redshiftProvisioned"
      : preset !== "postgresql" && preset !== "clickhouse"
        ? preset
        : null;
  return {
    id: null,
    name: "",
    engine,
    host: "",
    port: defaultPort(engine, "disable"),
    database: "",
    username: "",
    // Off, like every other client's default: a profile that needs TLS says
    // so with one tick, and the form says in words when a route is plaintext.
    tlsMode: service ? "verify-full" : "disable",
    ...(service && {
      aws: awsSettings(service),
      awsCaBundle: engine === "redshift" ? "awsRedshift" : "awsRds",
    }),
    caCertificatePem: null,
    clientCertificatePath: "",
    clientKeyPath: "",
    clientCertificateAuth: false,
    connectTimeoutSeconds:
      engine === "redshift" ? REDSHIFT_CONNECT_TIMEOUT_SECONDS : 10,
    queryTimeoutSeconds: 30,
    ssh: null,
    historyEnabled: true,
    readOnly: false,
    // Empty is every database the account can open: a new profile shows the
    // whole server until its owner narrows it.
    databases: [],
    // Empty is the tree's top level, where an unfiled connection sits.
    folder: "",
  };
}

/**
 * The draft the form opens on: an existing profile as it stands, or an empty
 * one on the engine the New menu was asked for — the data source's engine is
 * picked before the dialog opens, the way DataGrip picks a driver. A menu
 * opened on a folder row passes that folder too, so the new data source is
 * already filed into the folder it was asked for.
 */
export function draftFromProfile(
  profile?: ConnectionProfile,
  engine: Engine | ConnectionPreset = "postgresql",
  folder = "",
): ConnectionDraft {
  return profile
    ? {
        id: profile.id,
        name: profile.name,
        engine: profile.engine,
        host: profile.host,
        port: profile.port,
        ...(profile.endpointHostname && {
          endpointHostname: profile.endpointHostname,
        }),
        ...(profile.iamEndpointPort != null && {
          iamEndpointPort: profile.iamEndpointPort,
        }),
        database: profile.database,
        username: profile.username,
        tlsMode: profile.tlsMode,
        caCertificatePem: profile.caCertificatePem,
        ...(profile.aws && { aws: { ...profile.aws } }),
        ...(profile.awsCaBundle && { awsCaBundle: profile.awsCaBundle }),
        ...(profile.ssm && { ssm: { ...profile.ssm } }),
        ...(profile.kube && { kube: { ...profile.kube } }),
        ...(profile.redshiftDataApi && { redshiftDataApi: true }),
        clientCertificatePath: profile.clientCertificatePath ?? "",
        clientKeyPath: profile.clientKeyPath ?? "",
        clientCertificateAuth: profile.clientCertificateAuth ?? false,
        connectTimeoutSeconds: profile.connectTimeoutSeconds,
        queryTimeoutSeconds: profile.queryTimeoutSeconds,
        // A copy, not the profile's own object: the form edits the draft in
        // place, and a shared object would edit the saved profile with it.
        ssh: profile.ssh ? { ...profile.ssh } : null,
        // A profile saved before the switch existed was recording, and the
        // form must not quietly turn that off by sending a missing field.
        historyEnabled: profile.historyEnabled ?? true,
        readOnly: profile.readOnly ?? false,
        // A copy for the same reason the SSH settings are copied: the form
        // edits the draft in place, and a shared array would edit the saved
        // profile with it.
        databases: [...(profile.databases ?? [])],
        // A profile filed before folders existed has none, which is the top
        // level it is already drawn at.
        folder: profile.folder ?? "",
      }
    : { ...emptyDraft(engine), folder };
}

// The store keeps a saved password against the whole route, not only the
// address: `same_target` in Rust compares the SSH settings too, because
// `db:5432` reached through one bastion and through another can be two
// different servers. The form has to draw the same line, or it would offer to
// keep a password the store will refuse to keep.
export function connectionTargetChanged(
  draft: ConnectionDraft,
  previous: ConnectionProfile | null,
): boolean {
  if (!previous) return false;
  return (
    (
      [
        "engine",
        "host",
        "port",
        "database",
        "username",
        "tlsMode",
        "caCertificatePem",
      ] as const
    ).some((key) => draft[key] !== previous[key]) ||
    (draft.endpointHostname?.trim() || null) !==
      (previous.endpointHostname || null) ||
    (draft.iamEndpointPort ?? null) !== (previous.iamEndpointPort ?? null) ||
    draft.clientCertificatePath !== (previous.clientCertificatePath ?? "") ||
    draft.clientKeyPath !== (previous.clientKeyPath ?? "") ||
    draft.clientCertificateAuth !== (previous.clientCertificateAuth ?? false) ||
    connectionSshTargetChanged(draft, previous) ||
    (draft.awsCaBundle ?? "none") !== (previous.awsCaBundle ?? "none") ||
    differentSettings(draft.aws, previous.aws) ||
    differentSettings(draft.ssm, previous.ssm) ||
    Boolean(draft.redshiftDataApi) !== Boolean(previous.redshiftDataApi) ||
    differentSettings(draft.kube, previous.kube)
  );
}

/**
 * What the explorer's tree belongs to: the target above, plus which databases
 * the profile shows. A narrowed tree is a different tree and has to be
 * reloaded — but choosing databases says nothing about which credential the
 * connection uses, so this is deliberately not the line a password is decided
 * against.
 */
function differentSettings<T extends object>(
  left?: T | null,
  right?: T | null,
) {
  if (!left || !right) return Boolean(left) !== Boolean(right);
  return (Object.keys(left) as Array<keyof T>).some(
    (key) => left[key] !== right[key],
  );
}

export function explorerTargetChanged(
  draft: ConnectionDraft,
  previous: ConnectionProfile | null,
): boolean {
  if (!previous) return false;
  return (
    connectionTargetChanged(draft, previous) ||
    chosenDatabases(draft).join("\u001f") !==
      chosenDatabases(previous).join("\u001f")
  );
}

/** The chosen databases as the backend keeps them: trimmed, unique, sorted. */
export function chosenDatabases(draft: ConnectionDraft): string[] {
  return [...new Set((draft.databases ?? []).map((name) => name.trim()))]
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
}

export function connectionSshTargetChanged(
  draft: ConnectionDraft,
  previous: ConnectionProfile | null,
): boolean {
  if (!previous) return false;
  const previousSsh = previous.ssh ?? null;
  const currentSsh = draft.ssh ?? null;
  if (previousSsh === null || currentSsh === null) {
    return previousSsh !== currentSsh;
  }
  return (
    previousSsh.host !== currentSsh.host ||
    previousSsh.port !== currentSsh.port ||
    previousSsh.username !== currentSsh.username ||
    // A key passphrase is not an account password: changing how the login is
    // made changes what the stored secret would be used for.
    previousSsh.auth !== currentSsh.auth ||
    (previousSsh.auth === "privateKey" ? previousSsh.privateKeyPath : "") !==
      (currentSsh.auth === "privateKey" ? currentSsh.privateKeyPath : "") ||
    (previousSsh.auth === "agent"
      ? (previousSsh.agentSocketPath ?? "")
      : "") !==
      (currentSsh.auth === "agent" ? (currentSsh.agentSocketPath ?? "") : "")
  );
}

export type ConnectionField =
  | "clientKey"
  | "host"
  | "port"
  | "database"
  | "username"
  | "tlsMode"
  | "endpointHostname"
  | "iamEndpointPort"
  | "awsRegion"
  | "awsCluster"
  | "awsWorkgroup"
  | "awsSecret"
  | "route"
  | "ssmTarget"
  | "ssmRegion"
  | "pluginPath"
  | "kubeContext"
  | "kubeNamespace"
  | "kubeTarget"
  | "kubeconfig"
  | "kubectlPath"
  | "name"
  | "connectTimeout"
  | "queryTimeout"
  | "clientCertificate"
  | "tlsEnabled"
  | "sshHost"
  | "sshPort"
  | "sshUsername"
  | "sshKey"
  | "sshSecret"
  | "sshSocket"
  | "password";
export type ConnectionFieldIssue = { field: ConnectionField; message: string };

function validEndpointHostname(hostname: string): boolean {
  if (!hostname.includes(":"))
    return /^[a-z0-9._-]{1,253}$/i.test(hostname) && /[a-z0-9]/i.test(hostname);
  if (!/^[a-f0-9:.]+$/i.test(hostname)) return false;
  try {
    return Boolean(new URL(`http://[${hostname}]/`).hostname);
  } catch {
    return false;
  }
}

/** Resolve endpoint defaults before dropping fields used by the database wire. */
function draftForRoute(draft: ConnectionDraft): ConnectionDraft {
  if (!draft.redshiftDataApi) return draft;

  const hostname = databaseEndpointHostname(draft).trim();
  const endpoint = validEndpointHostname(hostname)
    ? awsEndpoint(hostname)
    : null;
  const aws = draft.aws;
  const inferred = endpoint?.service === aws?.service ? endpoint : null;
  return {
    ...draft,
    host: "",
    port: defaultPort(draft.engine, "verify-full"),
    username: aws?.service === "redshiftServerless" ? "" : draft.username,
    endpointHostname: null,
    iamEndpointPort: null,
    tlsMode: "verify-full",
    caCertificatePem: null,
    awsCaBundle: "none",
    clientCertificatePath: "",
    clientKeyPath: "",
    clientCertificateAuth: false,
    ...(aws && {
      aws: {
        ...aws,
        region: aws.region || inferred?.region || "",
        clusterIdentifier:
          aws.service === "redshiftProvisioned"
            ? aws.clusterIdentifier.trim() || inferred?.identifier || ""
            : "",
        workgroupName:
          aws.service === "redshiftServerless"
            ? aws.workgroupName.trim() || inferred?.identifier || ""
            : "",
        autoCreateUser: false,
        dbGroups: "",
      },
    }),
  };
}

export function* connectionFieldIssues(
  input: ConnectionDraft,
  passwordMode: PasswordMode,
  passwordValue: string,
  original: ConnectionProfile | null,
  // An unstated decision is Keep, as the IPC contract says: saying nothing
  // about a stored secret must not change it.
  sshPassphraseMode: PasswordMode = "keep",
  sshPassphraseValue: string = "",
): Generator<ConnectionFieldIssue, void> {
  const draft = draftForRoute(input);
  if (!draft.redshiftDataApi && !draft.host.trim())
    yield { field: "host", message: "Host is required" };
  if (
    !Number.isInteger(Number(draft.port)) ||
    Number(draft.port) < 1 ||
    Number(draft.port) > 65535
  )
    yield { field: "port", message: "Port must be between 1 and 65535" };
  if (!draft.database.trim())
    yield { field: "database", message: "Database is required" };
  if (
    !draft.username.trim() &&
    !(draft.engine === "redshift" && usesIam(draft)) &&
    !usesSecretsManager(draft)
  )
    yield { field: "username", message: "Username is required" };
  const endpointHostname = draft.endpointHostname?.trim();
  if (endpointHostname && !validEndpointHostname(endpointHostname))
    yield {
      field: "endpointHostname",
      message: "Enter an endpoint hostname without a scheme, port or path",
    };
  if (
    draft.iamEndpointPort != null &&
    (!Number.isInteger(draft.iamEndpointPort) ||
      draft.iamEndpointPort < 1 ||
      draft.iamEndpointPort > 65535)
  )
    yield {
      field: "iamEndpointPort",
      message: "IAM endpoint port must be between 1 and 65535",
    };
  const inferred = awsEndpoint(databaseEndpointHostname(draft));
  if (draft.aws?.region && !awsRegions.test(draft.aws.region)) {
    yield { field: "awsRegion", message: "Enter a valid AWS region" };
  }
  if (draft.redshiftDataApi) {
    if (
      draft.engine !== "redshift" ||
      !draft.aws?.service.startsWith("redshift") ||
      !usesIam(draft) ||
      draft.kube ||
      draft.ssh ||
      draft.ssm
    ) {
      yield {
        field: "route",
        message: "Redshift Data API requires the AWS IAM route",
      };
    }
    if (!draft.aws?.region && inferred?.service !== draft.aws?.service) {
      yield {
        field: "awsRegion",
        message: "Enter an AWS region for Redshift Data API",
      };
    }
    if (
      draft.aws?.service === "redshiftServerless" &&
      !draft.aws.workgroupName.trim() &&
      inferred?.service !== draft.aws.service
    ) {
      yield {
        field: "awsWorkgroup",
        message: "Enter the Redshift Serverless workgroup name",
      };
    }
  }
  if (usesSecretsManager(draft)) {
    const secretId = draft.aws?.secretId?.trim();
    if (!secretId || new TextEncoder().encode(secretId).length > 2048) {
      yield {
        field: "awsSecret",
        message: "Enter an AWS secret ARN or name up to 2048 bytes",
      };
    }
  }
  if (usesIam(draft) && draft.aws) {
    const hasExplicitCa =
      !!draft.caCertificatePem ||
      (!!draft.awsCaBundle && draft.awsCaBundle !== "none");
    if (
      !draft.redshiftDataApi &&
      draft.tlsMode !== "verify-full" &&
      !(draft.tlsMode === "verify-ca" && hasExplicitCa)
    )
      yield {
        field: draft.ssm ? "route" : "tlsMode",
        message:
          "AWS IAM authentication requires full TLS verification or Verify CA with an explicit CA bundle",
      };
    if (!draft.aws.region && !inferred && !draft.redshiftDataApi)
      yield {
        field: "awsRegion",
        message: "Enter a valid AWS region for IAM authentication",
      };
    if (
      draft.aws.service === "redshiftProvisioned" &&
      !draft.aws.clusterIdentifier.trim() &&
      inferred?.service !== "redshiftProvisioned"
    )
      yield {
        field: "awsCluster",
        message: "Enter the Redshift cluster identifier",
      };
  }
  if (draft.ssm) {
    if (draft.ssh || draft.engine === "clickhouse")
      yield {
        field: "route",
        message: "Choose a single compatible connection route",
      };
    if (draft.tlsMode !== "verify-full")
      yield {
        field: "route",
        message:
          "AWS SSM port forwarding requires TLS with certificate and hostname verification",
      };
    if (!/^(?:i|mi)-[A-Za-z0-9_-]{1,125}$/.test(draft.ssm.target.trim()))
      yield {
        field: "ssmTarget",
        message: "Enter an EC2 instance ID or SSM managed node ID",
      };
    if (draft.ssm.region && !awsRegions.test(draft.ssm.region))
      yield { field: "ssmRegion", message: "Enter a valid SSM AWS region" };
    if (draft.ssm.pluginPath && !draft.ssm.pluginPath.startsWith("/"))
      yield {
        field: "pluginPath",
        message: "Enter the full path to session-manager-plugin",
      };
  }
  if (draft.kube) {
    yield* kubeFieldIssues(draft);
  }
  if (
    !Number.isInteger(Number(draft.connectTimeoutSeconds)) ||
    Number(draft.connectTimeoutSeconds) < 1 ||
    Number(draft.connectTimeoutSeconds) > 120
  )
    yield {
      field: "connectTimeout",
      message: "Connect timeout must be between 1 and 120 seconds",
    };
  if (
    !Number.isInteger(Number(draft.queryTimeoutSeconds)) ||
    Number(draft.queryTimeoutSeconds) < 1 ||
    Number(draft.queryTimeoutSeconds) > 3600
  )
    yield {
      field: "queryTimeout",
      message: "Query timeout must be between 1 and 3600 seconds",
    };

  const certificate = (draft.clientCertificatePath ?? "").trim();
  const key = (draft.clientKeyPath ?? "").trim();
  if (
    draft.clientCertificateAuth &&
    (draft.engine !== "clickhouse" || !certificate || !key)
  )
    yield {
      field: !certificate ? "clientCertificate" : "clientKey",
      message: "Certificate login requires a ClickHouse client identity",
    };
  if (certificate || key) {
    if (!certificate || !key)
      yield {
        field: !certificate ? "clientCertificate" : "clientKey",
        message: "Choose both the client certificate and its private key",
      };
    for (const [field, path] of [
      ["clientCertificate", certificate],
      ["clientKey", key],
    ] as const) {
      if (path && !path.startsWith("/"))
        yield {
          field,
          message: "Choose the client certificate and key by their full paths",
        };
    }
    if (draft.tlsMode === "disable")
      yield {
        field: "tlsEnabled",
        message: "A client certificate requires TLS",
      };
  }
  if (draft.ssh) {
    if (!draft.ssh.host.trim())
      yield { field: "sshHost", message: "SSH host is required" };
    if (
      !Number.isInteger(Number(draft.ssh.port)) ||
      Number(draft.ssh.port) < 1 ||
      Number(draft.ssh.port) > 65535
    )
      yield {
        field: "sshPort",
        message: "SSH port must be between 1 and 65535",
      };
    if (!draft.ssh.username.trim())
      yield { field: "sshUsername", message: "SSH username is required" };
    if (draft.ssh.auth === "privateKey") {
      const keyPath = draft.ssh.privateKeyPath.trim();
      if (!keyPath)
        yield { field: "sshKey", message: "SSH private key path is required" };
      // Rust reads the key by its path alone and refuses anything relative,
      // `~` included, so the form refuses it in the same words.
      else if (!keyPath.startsWith("/"))
        yield {
          field: "sshKey",
          message: "Choose the SSH private key by its full path",
        };
    } else if (
      // A password login has one secret and no key, so a profile that has
      // neither stored nor typed one cannot connect and must not be saved as
      // though it could.
      draft.ssh.auth === "password" &&
      !original?.hasSshPassphrase &&
      sshPassphraseMode !== "replace"
    ) {
      yield { field: "sshSecret", message: "Enter the SSH password" };
    }

    if (
      draft.ssh.auth === "agent" &&
      draft.ssh.agentSocketPath?.trim() &&
      !draft.ssh.agentSocketPath.trim().startsWith("/")
    )
      yield {
        field: "sshSocket",
        message: "Enter the SSH agent socket by its full path",
      };
    if (
      original?.hasSshPassphrase &&
      connectionSshTargetChanged(draft, original) &&
      sshPassphraseMode === "keep"
    ) {
      yield {
        field: "sshSecret",
        message: "Enter the SSH passphrase again — the tunnel settings changed",
      };
    }
    if (sshPassphraseMode === "replace" && !sshPassphraseValue)
      yield {
        field: "sshSecret",
        message: "Enter a replacement SSH passphrase",
      };
  } else if (original?.hasSshPassphrase && sshPassphraseMode !== "forget") {
    yield {
      field: "route",
      message:
        "Forget or replace the saved SSH key passphrase before disabling SSH",
    };
  }

  // Only a password that actually exists has to be decided about: the store
  // checks the target exactly when the profile carries a credential.
  if (
    passwordMode === "keep" &&
    original?.hasPassword &&
    connectionTargetChanged(draft, original)
  )
    yield {
      field: "password",
      message: "Enter the password again — the connection target changed",
    };
  if (passwordMode === "replace" && !passwordValue)
    yield { field: "password", message: "Enter a replacement password" };
}

export function connectionFieldIssue(
  ...args: Parameters<typeof connectionFieldIssues>
): ConnectionFieldIssue | null {
  const first = connectionFieldIssues(...args).next();
  return first.done ? null : first.value;
}

export function validateConnectionForm(
  ...args: Parameters<typeof connectionFieldIssue>
): string {
  return connectionFieldIssue(...args)?.message ?? "";
}

export function connectionPayload(
  input: ConnectionDraft,
  passwordMode: PasswordMode,
  passwordValue: string,
  // An unstated decision is Keep, as the IPC contract says: saying nothing
  // about a stored secret must not change it.
  sshPassphraseMode: PasswordMode = "keep",
  sshPassphraseValue: string = "",
): {
  draft: ConnectionDraft;
  password: PasswordChange;
  sshPassphrase: PasswordChange;
} {
  const draft = draftForRoute(input);
  const ssh = draft.ssh
    ? ({
        ...draft.ssh,
        port: Number(draft.ssh.port),
        host: draft.ssh.host.trim(),
        username: draft.ssh.username.trim(),
        // Rust refuses a key path a password login would not use, and the form
        // keeps one aside while the other method is selected.
        privateKeyPath:
          draft.ssh.auth === "privateKey"
            ? draft.ssh.privateKeyPath.trim()
            : "",
        agentSocketPath:
          draft.ssh.auth === "agent"
            ? (draft.ssh.agentSocketPath ?? "").trim()
            : "",
      } as SshSettings)
    : null;

  return {
    draft: {
      ...draft,
      name: connectionName(draft),
      databases: chosenDatabases(draft),
      // Trimmed rather than sent as typed: a folder is only a name in the
      // tree, and " mock-server" beside "mock-server" would read as one
      // folder and group as two.
      folder: (draft.folder ?? "").trim(),
      ssh,
      port: Number(draft.port),
      ...(draft.endpointHostname != null && {
        endpointHostname: draft.endpointHostname.trim() || null,
      }),
      caCertificatePem: draft.caCertificatePem || null,
      ...(draft.aws && {
        aws: {
          ...draft.aws,
          region: draft.aws.region.trim(),
          profile: draft.aws.profile.trim(),
          clusterIdentifier: draft.aws.clusterIdentifier.trim(),
          workgroupName: draft.aws.workgroupName.trim(),
          secretId: usesSecretsManager(draft)
            ? draft.aws.secretId?.trim()
            : undefined,
        },
      }),
      ...(draft.kube && {
        kube: {
          context: draft.kube.context.trim(),
          namespace: draft.kube.namespace.trim(),
          target: draft.kube.target.trim(),
          kubeconfig: draft.kube.kubeconfig.trim(),
          kubectlPath: draft.kube.kubectlPath.trim(),
        },
      }),
      ...(draft.ssm && {
        ssm: {
          ...draft.ssm,
          target: draft.ssm.target.trim(),
          region: draft.ssm.region.trim(),
          awsProfile: draft.ssm.awsProfile.trim(),
          pluginPath: draft.ssm.pluginPath.trim(),
        },
      }),
      clientCertificatePath: (draft.clientCertificatePath ?? "").trim(),
      clientKeyPath: (draft.clientKeyPath ?? "").trim(),
      clientCertificateAuth: draft.clientCertificateAuth ?? false,
      connectTimeoutSeconds: Number(draft.connectTimeoutSeconds),
      queryTimeoutSeconds: Number(draft.queryTimeoutSeconds),
    },
    password: usesAwsDatabaseCredentials(draft)
      ? { action: "forget" }
      : passwordMode === "replace"
        ? { action: "replace", value: passwordValue }
        : { action: passwordMode },
    sshPassphrase:
      draft.ssh?.auth === "agent"
        ? { action: "forget" }
        : sshPassphraseMode === "replace"
          ? { action: "replace", value: sshPassphraseValue }
          : { action: sshPassphraseMode },
  };
}
