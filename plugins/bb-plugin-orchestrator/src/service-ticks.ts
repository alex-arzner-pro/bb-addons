/**
 * §32.5 п. 1 (PLUG-535, ADR-0078): тело 5-секундного такта сервиса (`timersTimer`).
 * Запускает `pumpRunQueue` только когда хотя бы один проект в режиме `strict`.
 */
export interface FastServiceTickDeps {
  checkWatchdogTimers: () => Promise<unknown> | unknown;
  checkHelperTimers: () => Promise<unknown> | unknown;
  pumpRelease: () => Promise<unknown> | unknown;
  pumpRunQueue: () => Promise<unknown> | unknown;
  hasStrict: () => boolean;
}

export async function runFastServiceTick(deps: FastServiceTickDeps): Promise<void> {
  await deps.checkWatchdogTimers();
  await deps.checkHelperTimers();
  await deps.pumpRelease();
  if (deps.hasStrict()) {
    await deps.pumpRunQueue();
  }
}
