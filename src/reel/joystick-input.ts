// One meaning for a joystick step, shared by the sandbox run and the reel.
//
// Directions and fire are CIA port bits (`session/joystick_set`). The second and third fire
// button of a pad pull the POT X / POT Y line of the same port low, which the SID reads
// (`session/pot_set`, Spec 876): 0 = pressed, $FF = open.
import type { JoyDirection } from "../project-knowledge/scenario-gherkin.js";

type Call = (method: string, params: Record<string, unknown>) => Promise<unknown>;

export class JoystickInput {
  /** Ports whose POT lines a step of this run holds: only those are cleared, so a value the
   *  start state brought along (a paddle) survives a press that never touched it. */
  private readonly pots = new Set<1 | 2>();

  constructor(private readonly call: Call, private readonly source: string) {}

  /** The stick goes down; `atCycle` = the cycle an input offset puts it on. */
  async press(port: 1 | 2, directions: readonly JoyDirection[], text: string, atCycle?: number): Promise<void> {
    const fire2 = directions.includes("fire2");
    const fire3 = directions.includes("fire3");
    if ((fire2 || fire3) && atCycle !== undefined) {
      throw new Error(
        `"${text}": fire2 / fire3 cannot take an input offset (--input-offset, --jitter-seed, --sweep) — ` +
          `the runtime's session/pot_set has no cycle of its own. Run this scenario without one.`,
      );
    }
    const set: Record<string, unknown> = { port, source: this.source };
    for (const d of directions) if (d !== "fire2" && d !== "fire3") set[d] = true;
    await this.call("session/joystick_set", atCycle === undefined ? set : { ...set, at_cycle: atCycle });
    if (fire2 || fire3) {
      await this.call("session/pot_set", { port, x: fire2 ? 0 : 0xff, y: fire3 ? 0 : 0xff });
      this.pots.add(port);
    }
  }

  /** Everything on the port is let go. */
  async release(port: 1 | 2, atCycle?: number): Promise<void> {
    await this.call("session/joystick_clear", atCycle === undefined ? { port } : { port, at_cycle: atCycle });
    if (this.pots.delete(port)) await this.call("session/pot_clear", { port });
  }
}
