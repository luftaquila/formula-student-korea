// Claim and control compare the whole tab identity. Explicit lease release
// checks the account separately to allow recovery from a closed tab.
export function controllerEmail(controller) {
  return controller?.split("#", 1)[0] || null;
}

export function controllerDenial(session, actor) {
  if (!session?.controller || session.controller === actor) return null;
  const controller = controllerEmail(session.controller);
  return {
    status: 409,
    message: `다른 사용자가 제어 중입니다: ${controller}`,
    context: { event_type: session.event_type, controller, requested_actor: actor },
  };
}

export function sameSelection(previous, next) {
  const teamId = team => team?.teamId ?? team?.id ?? null;
  return (previous?.event_name ?? null) === (next?.event_name ?? null)
    && teamId(previous?.team) === teamId(next?.team)
    && (previous?.team?.num ?? null) === (next?.team?.num ?? null);
}

export function canCommitStart(before, current, actor) {
  return !!current && !current.armed && current.run_id === before.run_id
    && current.controller === before.controller && !controllerDenial(current, actor)
    && sameSelection(before, current);
}
