/**
 * A failure shown once per distinct message. The same message is not shown
 * again until a success clears it, so a fault that repeats on every tick reaches
 * the owner once, and a fault that comes back after a success shows again.
 */
export class DedupedNotice {
  private last: string | undefined;

  constructor(private readonly show: (message: string) => void) {}

  /** Show `message`, unless it is the one already shown. */
  report(message: string): void {
    if (message !== this.last) this.show(message);
    this.last = message;
  }

  /** A success: the next failure is shown, whatever it says. */
  clear(): void {
    this.last = undefined;
  }
}
