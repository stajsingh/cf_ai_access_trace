export function initial() {
  return { grant: null, generation: 1, bound: 1, traces: {}, history: [], audit: [], revision: 0 };
}

export function status(state, now) {
  if (!state.grant) return 'none';
  return state.grant.expires <= now ? 'expired' : state.grant.status;
}

// Commands originate only from explicit controls. The chat endpoint never calls this function.
export function apply(state, action, actor, now, requestId) {
  const phase = status(state, now);
  if (action === 'request') {
    if (actor !== 'jordan') throw Error('Only Jordan can request access.');
    if (phase === 'pending' || phase === 'approved') throw Error('A request is already open.');
    state.grant = {
      id: crypto.randomUUID(),
      requester: actor,
      status: 'pending',
      bot: 'release-bot',
      repo: 'acme/storefront',
      env: 'staging',
      scope: 'deploy:write',
      requested: now,
      expires: now + 900,
    };
    return 'Requested deploy:write for release-bot in staging. Sam must review within 15 minutes.';
  }
  if (action === 'approve' || action === 'reject') {
    if (phase !== 'pending' || requestId !== state.grant.id)
      throw Error('This request is stale or already resolved.');
    if (actor === state.grant.requester || actor !== 'sam')
      throw Error('A different reviewer must approve.');
    state.grant.status = action === 'approve' ? 'approved' : 'rejected';
    state.grant.reviewer = actor;
    state.grant.reviewed = now;
    if (action === 'approve') state.grant.expires = now + 900;
    return action === 'approve'
      ? 'Sam approved staging for 15 minutes. Run the API check again.'
      : 'Sam rejected the request. The bot retains read access only.';
  }
  if (actor !== 'jordan') throw Error('Switch to Jordan to manage the workload.');
  if (action === 'rotate') {
    if (state.generation === 2) throw Error('Key already rotated. Exchange a new token.');
    state.generation = 2;
    return 'Rotated the workload key. The existing token still references key v1.';
  }
  if (action === 'exchange') {
    if (state.generation === state.bound) throw Error('The token already matches this key.');
    state.bound = state.generation;
    return 'XJWT issued a token bound to key v2. Run the API check again.';
  }
  throw Error('Unknown operation.');
}
