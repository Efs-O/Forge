import { useEffect, useState } from 'react';
import { vscode } from './vscode';

/**
 * Ask the host for the day's opening while an empty chat is on screen, and
 * count how often it said to play (`forgeOpening.ts` holds the rule). The host
 * asks back when the sidebar or the window comes into view again. A window left
 * in view overnight gets neither, so the first movement or key of a new day asks
 * too: a timer at midnight would play it to an empty room.
 */
export function useForgeOpening(onScreen: boolean): number {
  const [plays, setPlays] = useState(0);
  useEffect(() => {
    if (!onScreen) return;
    let askedOn = '';
    const ask = (): void => {
      askedOn = new Date().toDateString();
      vscode.postMessage({ type: 'openingReady' });
    };
    const onActivity = (): void => {
      if (new Date().toDateString() !== askedOn) ask();
    };
    const receive = (event: MessageEvent<unknown>): void => {
      const message = event.data;
      if (typeof message !== 'object' || message === null) return;
      if (!('type' in message) || message.type !== 'opening' || !('step' in message)) return;
      if (message.step === 'ask') ask();
      if (message.step === 'play') setPlays((count) => count + 1);
    };
    window.addEventListener('message', receive);
    window.addEventListener('pointermove', onActivity);
    window.addEventListener('keydown', onActivity);
    ask();
    return () => {
      window.removeEventListener('message', receive);
      window.removeEventListener('pointermove', onActivity);
      window.removeEventListener('keydown', onActivity);
    };
  }, [onScreen]);
  return plays;
}
