// The photo gets clearer after this many messages from EACH person, so one
// member cannot unlock it alone by sending lots of messages.
export const REVEAL_STEPS = [0, 4, 8, 12, 16];
export const FINAL_STAGE = REVEAL_STEPS.length - 1;
// Width in pixels that the photo is shrunk to before it leaves the server.
export const STAGE_WIDTHS = [5, 10, 18, 34, 720];

export function revealProgress(mine, theirs) {
  const shared = Math.min(mine, theirs);
  let stage = 0;
  while (stage < FINAL_STAGE && shared >= REVEAL_STEPS[stage + 1]) stage += 1;
  const next = stage < FINAL_STAGE ? REVEAL_STEPS[stage + 1] : null;
  return {
    stage,
    finalStage: FINAL_STAGE,
    revealed: stage === FINAL_STAGE,
    percent: Math.min(100, Math.round(shared / REVEAL_STEPS[FINAL_STAGE] * 100)),
    needFromMe: next === null ? 0 : Math.max(0, next - mine),
    needFromThem: next === null ? 0 : Math.max(0, next - theirs)
  };
}

// About 1.4 miles. Exact positions are never saved or sent to anyone.
export const roundCoordinate = value => Math.round(value * 50) / 50;

export const milesSql = (a, b) => `3958.8*2*ASIN(SQRT(LEAST(1,
  POWER(SIN(RADIANS(${a}.latitude-${b}.latitude)/2),2)
  +COS(RADIANS(${a}.latitude))*COS(RADIANS(${b}.latitude))
   *POWER(SIN(RADIANS(${a}.longitude-${b}.longitude)/2),2))))`;
