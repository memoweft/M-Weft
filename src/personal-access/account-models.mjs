import { PRIVATE_PROFILE_ID, publicAccountModel, publicModelOperation } from '../personal-account-models/index.mjs';
import { reasoningCapability } from '../model-reasoning.mjs';
import { failure, modelProjection } from './common.mjs';
import { PUBLIC_CODES } from './constants.mjs';

export function createAccountModelOperations(context) {
  const accountModelForProfile = (ownerId, profileId, account = context.accountState(ownerId)) => Object.values(account.accountModels ?? {})
    .find((model) => Object.values(model.revisions).some((revision) => revision.profileId === profileId));

  const modelVisible = (ownerId, profileId, account = context.accountState(ownerId), root = context.rootState) => {
    if (typeof profileId !== 'string') return false;
    if (profileId.startsWith('private-model-')) {
      const model = PRIVATE_PROFILE_ID.test(profileId) ? accountModelForProfile(ownerId, profileId, account) : null;
      if (model?.status !== 'active') return false;
      return !Object.values(account.modelOperations ?? {}).some((operation) =>
        operation.accountModelId === model.accountModelId &&
        ['stop_using', 'remove'].includes(operation.kind) &&
        ['pending', 'applying', 'uncertain'].includes(operation.status));
    }
    if (ownerId === (root.executionOwnerId ?? root.legacyOwnerId)) return true;
    const marker = root.sharedModelProfiles.find((item) => item.id === profileId);
    if (!marker) return false;
    try { return context.sharedProfileIsFormal(marker) === true; } catch { return false; }
  };

  const modelSelectable = (ownerId, profileId, account = context.accountState(ownerId), root = context.rootState) => {
    if (!modelVisible(ownerId, profileId, account, root)) return false;
    if (!profileId.startsWith('private-model-')) return true;
    const model = accountModelForProfile(ownerId, profileId, account);
    return model?.revisions[String(model.runtimeRevision)]?.profileId === profileId;
  };

  // The public /models response and its invalidation marker share this exact
  // projection. A caller holding a committed snapshot supplies both objects.
  const visibleModels = (ownerId, models, account = context.accountState(ownerId), root = context.rootState) => {
    if (!Array.isArray(models)) throw failure('BACKEND_UNAVAILABLE', 503);
    const projected = models.flatMap(row => modelProjection([row]));
    for (const service of Object.values(account.modelServices ?? {})) if (service.status === 'active') for (const row of service.models) {
      if (!row.pendingInstallation || !row.profileId || projected.some(model => model.id === row.profileId)) continue;
      const record = accountModelForProfile(ownerId, row.profileId, account);
      if (!record) continue;
      const publicRow = publicAccountModel(record, true);
      projected.push({ id: row.profileId, name: row.name, model: row.modelId, configured: true, source: 'host', pendingInstallation: true,
        deepThinking: row.deepThinking ?? publicRow.deepThinking, routeFingerprint: publicRow.routeFingerprint,
        modelTier: publicRow.modelTier, sourceKind: publicRow.sourceKind });
    }
    const serviceRows = new Map();
    for (const service of Object.values(account.modelServices ?? {})) {
      if (service.status !== 'active') continue;
      for (const row of service.models) {
        for (const id of new Set([row.profileId, ...(row.profileIds ?? [])].filter(Boolean))) serviceRows.set(id, { row, service });
      }
    }
    const result = projected.filter(item => modelSelectable(ownerId, item.id, account, root)).map(item => {
      const owned = item.id.startsWith('private-model-') ? accountModelForProfile(ownerId, item.id, account) : null;
      const serviceEntry = serviceRows.get(item.id);
      const name = serviceEntry?.row?.name || owned?.name || item.name;
      let deepThinking = item.deepThinking;
      if (deepThinking?.supported !== true) {
        const rev = owned?.revisions?.[String(owned.runtimeRevision)];
        const explicitOff = serviceEntry?.row?.deepThinking?.supported === false || rev?.deepThinking?.supported === false;
        if (!explicitOff) {
          if (serviceEntry?.row?.deepThinking?.supported === true) {
            deepThinking = { ...serviceEntry.row.deepThinking };
          } else if (rev || serviceEntry) {
            const inferred = reasoningCapability({
              model: rev?.modelId ?? serviceEntry?.row?.modelId ?? item.model,
              baseUrl: rev?.baseUrl ?? serviceEntry?.service?.baseUrl,
              name,
              interfaceType: rev?.interfaceType ?? serviceEntry?.service?.interfaceType,
            });
            if (inferred.supported) deepThinking = inferred;
          }
        }
      }
      return owned ? { ...item, name, deepThinking, accountModelId: owned.accountModelId, revision: owned.revision } : { ...item, name, deepThinking };
    });
    if (result.length <= 500) return result;
    const required = new Set([account.defaultModelProfileId, account.backgroundModelProfileId,
      ...Object.values(account.sessions ?? {}).flatMap(session => [session.modelProfileId, session.pendingModelProfileId])]);
    const used = new Set(Object.values(account.modelServices ?? {}).flatMap(service => service.models.filter(row => row.lastUsedAt).flatMap(row => row.profileIds ?? [row.profileId])));
    const rank = row => required.has(row.id) ? 0 : !row.id.startsWith('private-model-') ||
      accountModelForProfile(ownerId, row.id, account)?.revisions?.['1']?.interfaceType === undefined ? 1 : used.has(row.id) ? 2 : 3;
    return result.map((row, index) => ({ row, index })).sort((a, b) => rank(a.row) - rank(b.row) || a.index - b.index).slice(0, 500).map(item => item.row);
  };

  const messageModelUsable = (ownerId, session, account = context.accountState(ownerId)) => !!session &&
    (modelVisible(ownerId, session.modelProfileId, account) ||
      (context.hostOwner(ownerId) && session.modelProfileId === undefined));

  function accountModelView(ownerId, record) {
    const profileId = record.revisions[String(record.runtimeRevision)].profileId;
    let configured = false;
    try { configured = context.accountModelManager?.hasCredential(profileId) === true; } catch { /* Unknown is not configured. */ }
    return publicAccountModel(record, configured);
  }

  function modelOperationResponse(ownerId, operation) {
    const model = context.accountState(ownerId).accountModels?.[operation.accountModelId];
    return { operation: publicModelOperation(operation),
      ...(model ? { model: accountModelView(ownerId, model) } : {}) };
  }

  function completeModelOperation(next, operation, result) {
    const model = next.accountModels[operation.accountModelId];
    if (!model || operation.status !== 'applying' && operation.status !== 'uncertain') return;
    const now = new Date(context.timestamp()).toISOString();
    if (operation.kind === 'create') {
      model.status = 'active';
    } else if (operation.kind === 'update') {
      if (operation.target) {
        const target = operation.target;
        model.revisions[String(target.runtimeRevision)] = {
          revision: target.runtimeRevision, profileId: target.profileId,
          baseUrl: target.baseUrl, modelId: target.modelId,
          ...(target.modelTier !== undefined ? { modelTier: target.modelTier } : {}),
          ...(target.interfaceType ? { interfaceType: target.interfaceType } : {}),
          ...(target.deepThinking ? { deepThinking: target.deepThinking } : {}),
          routeFingerprint: target.routeFingerprint, createdAt: now,
        };
        model.runtimeRevision = target.runtimeRevision;
      }
      if (operation.name !== undefined) model.name = operation.name;
      model.revision++;
      model.updatedAt = now;
    } else if (operation.kind === 'stop_using' || operation.kind === 'remove') {
      model.status = operation.kind === 'remove' ? 'removed' : 'stopped';
      model.revision++;
      model.updatedAt = now;
    } else if (operation.kind === 'test') {
      operation.testResult = { ...result, configured: result?.configured === true,
        reachable: result?.reachable === true, modelListed: result?.modelListed === true };
    }
    operation.status = 'succeeded'; operation.resultRevision = model.revision;
    delete operation.reasonCode; delete operation.errorCode;
    operation.updatedAt = now;
  }

  async function reconcileModelOperation(ownerId, requestId) {
    if (!context.accountModelManager) return;
    const operation = context.accountState(ownerId).modelOperations?.[requestId];
    if (!operation || operation.status !== 'uncertain' || operation.kind === 'test') return;
    let observed;
    try {
      observed = await context.accountModelManager.inspect({ ownerId, kind: operation.kind,
        target: operation.target, profileIds: Object.values(
          context.accountState(ownerId).accountModels[operation.accountModelId].revisions)
          .map((item) => item.profileId) });
    } catch { return; }
    if (observed?.applied !== true && observed?.clean !== true) return;
    await context.serial(() => context.mutate(ownerId, (next) => {
      const current = next.modelOperations?.[requestId];
      if (current?.status !== 'uncertain') return;
      if (observed.applied === true) completeModelOperation(next, current, observed);
      else {
        current.status = 'failed'; current.errorCode = 'ACCOUNT_MODEL_ROUTE_UNCONFIRMED';
        delete current.reasonCode;
        current.updatedAt = new Date(context.timestamp()).toISOString();
        if (current.kind === 'create') next.accountModels[current.accountModelId].status = 'failed';
      }
    }));
  }

  async function driveModelOperation(ownerId, requestId) {
    if (!context.accountModelManager || context.closing || context.storageFault) return;
    const before = context.accountState(ownerId).modelOperations?.[requestId];
    if (before?.status !== 'pending') return;
    await context.serial(() => context.mutate(ownerId, (next) => {
      const current = next.modelOperations?.[requestId];
      if (current?.status !== 'pending') return;
      current.status = 'applying'; current.updatedAt = new Date(context.timestamp()).toISOString();
      delete current.reasonCode;
    }));
    const operation = context.accountState(ownerId).modelOperations[requestId];
    if (operation.status !== 'applying') return;
    let result;
    try {
      if (operation.kind === 'create' || operation.kind === 'update') {
        result = operation.target ? await context.accountModelManager.apply({ ownerId,
          requestId, kind: operation.kind, accountModelId: operation.accountModelId,
          target: operation.target, stageRef: operation.stageRef,
          previousProfileId: operation.previousProfileId }) : { applied: true };
      } else if (operation.kind === 'test') {
        const model = context.accountState(ownerId).accountModels[operation.accountModelId];
        result = await context.accountModelManager.test({ ownerId,
          profileId: model.revisions[String(model.runtimeRevision)].profileId });
      } else {
        const model = context.accountState(ownerId).accountModels[operation.accountModelId];
        result = await context.accountModelManager.disable({ ownerId,
          profileIds: Object.values(model.revisions).map((item) => item.profileId),
          stageRefs: Object.values(context.accountState(ownerId).modelOperations ?? {})
            .filter((item) => item.accountModelId === operation.accountModelId && item.stageRef)
            .map((item) => item.stageRef) });
      }
      if (result?.applied === false) throw failure('ACCOUNT_MODEL_ROUTE_UNCONFIRMED', 503);
    } catch (error) {
      if (context.closing) return;
      const busy = error?.code === 'ACCOUNT_MODEL_BUSY';
      await context.serial(() => context.mutate(ownerId, (next) => {
        const current = next.modelOperations?.[requestId];
        if (current?.status !== 'applying') return;
        current.status = busy ? 'pending' : error?.definite === true ? 'failed' : 'uncertain';
        current.reasonCode = busy ? 'RUNTIME_BUSY' : 'ACCOUNT_MODEL_ROUTE_UNCONFIRMED';
        if (!busy) current.errorCode = PUBLIC_CODES.has(error?.code)
          ? error.code : 'ACCOUNT_MODEL_ROUTE_UNCONFIRMED';
        current.updatedAt = new Date(context.timestamp()).toISOString();
        if (current.status === 'failed' && current.kind === 'create') {
          next.accountModels[current.accountModelId].status = 'failed';
        }
      }));
      if (busy && !context.closing) {
        const timer = setTimeout(() => scheduleModelOperation(ownerId, requestId), 2000);
        timer.unref?.();
      }
      return;
    }
    if (context.closing) return;
    await context.serial(() => context.mutate(ownerId, (next) => {
      const current = next.modelOperations?.[requestId];
      if (current?.status === 'applying') completeModelOperation(next, current, result);
    }));
  }

  function scheduleModelOperation(ownerId, requestId) {
    const key = `${ownerId}|${requestId}`;
    if (context.activeModelOperations.has(key) || context.closing) return;
    const work = Promise.resolve().then(() => driveModelOperation(ownerId, requestId))
      .catch(() => {}).finally(() => context.activeModelOperations.delete(key));
    context.activeModelOperations.set(key, work);
  }

  return {
    accountModelForProfile,
    modelVisible,
    modelSelectable,
    visibleModels,
    messageModelUsable,
    accountModelView,
    modelOperationResponse,
    completeModelOperation,
    reconcileModelOperation,
    driveModelOperation,
    scheduleModelOperation,
    canUseModelProfile(ownerId, profileId, usage = 'bound') {
      return Object.hasOwn(context.rootState.accounts, ownerId) &&
        typeof profileId === 'string' && (usage === 'new' ? modelSelectable(ownerId, profileId)
          : modelVisible(ownerId, profileId));
    },
    isFormalLocalProfile(profileId) {
      const marker = context.rootState.sharedModelProfiles.find((item) => item.id === profileId);
      if (!marker) return false;
      try { return context.sharedProfileIsFormal(marker) === true; } catch { return false; }
    },
    privateAccountModelProof(ownerId, profileId) {
      if (!PRIVATE_PROFILE_ID.test(profileId ?? '') || !Object.hasOwn(context.rootState.accounts, ownerId)) return null;
      const model = accountModelForProfile(ownerId, profileId);
      const revision = model && Object.values(model.revisions)
        .find((item) => item.profileId === profileId);
      if (!revision || !modelVisible(ownerId, profileId)) return null;
      return { active: true, profileId, baseUrl: revision.baseUrl, modelId: revision.modelId,
        routeFingerprint: revision.routeFingerprint };
    }
  };
}
