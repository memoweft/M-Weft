/** A saved schedule is account intent, independent of its creating login's TTL. */
export function scheduledCommandSource(account, command) {
  const targetSession = account.sessions?.[command?.sessionId];
  const matchesSession = sid => sid === command.sessionId ||
    (typeof targetSession?.parentSessionId === 'string' && sid === targetSession.parentSessionId);
  const authorization = account.scheduleAuthorizations?.[command?.scheduleSourceId];
  if (authorization && command.ownerId === account.ownerId && matchesSession(authorization.sessionId) &&
      authorization.sourceDeviceId === command.sourceDeviceId && !account.devices?.[command.sourceDeviceId]?.revoked &&
      /^scheduled-[a-f0-9]{48}$/.test(command.requestId ?? '') && command.kind === 'session.message' && command.payload?.mode === 'queue') return true;
  const source = account.commands[command?.scheduleSourceId];
  return typeof command?.scheduleSourceId === 'string' && /^scheduled-[a-f0-9]{48}$/.test(command.requestId ?? '') &&
    command.kind === 'session.message' && command.payload?.mode === 'queue' &&
    source?.kind === 'session.message' && source.state === 'accepted_by_dsh' && !source.scheduleSourceId &&
    matchesSession(source.sessionId) && source.sourceDeviceId === command.sourceDeviceId &&
    command.ownerId === account.ownerId && source.ownerId === account.ownerId;
}
