/** The server matches these details again before it ends a session. */
export function terminable(
  session: { pid: string; user: string; backendStartedAt: string | null },
  readOnly: boolean,
): boolean {
  return (
    !readOnly &&
    !!session.user &&
    !!session.backendStartedAt &&
    /^[1-9]\d*$/.test(session.pid)
  );
}
