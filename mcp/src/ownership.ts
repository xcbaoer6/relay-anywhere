// The single-controller gate.
//
// agent-desktop's semantic actions bypass the relay engine's input
// ownership, so the bridge enforces the product rule itself: no agent
// mutation — semantic or coordinate — runs unless the bridge currently
// holds the engine control session for that agent. When a human takes
// control in a viewer, the engine ends the session; the next probe or
// mutation observes `control_taken` and the gate flips to human-held
// until the agent explicitly requests control again after the human
// releases it.

import { RelaySessionAdapter, relayReason } from "./adapters/relay-session.js";

export type ControlState = "free" | "agent" | "human";

export class ControlGate {
  private state: ControlState = "free";
  private ownerName: string | null = null;

  constructor(private readonly relay: RelaySessionAdapter) {}

  status(): { state: ControlState; owner: string | null } {
    if (this.state === "agent" && !this.relay.connected) {
      this.state = "human";
      this.ownerName = null;
    }
    return { state: this.state, owner: this.ownerName };
  }

  /** Try to give control to the named agent token holder. */
  async request(agentName: string): Promise<{ width: number; height: number }> {
    if (this.state === "agent" && this.relay.connected) {
      return this.relay.openControl();
    }
    try {
      const surface = await this.relay.openControl();
      this.state = "agent";
      this.ownerName = agentName;
      return surface;
    } catch (error) {
      if (relayReason(error) === "busy") {
        this.state = "human";
        const taken = new Error("another controller holds the desktop");
        taken.name = "HumanHasControl";
        throw taken;
      }
      throw error;
    }
  }

  release(): void {
    this.relay.closeControl();
    if (this.state === "agent") this.state = "free";
    this.ownerName = null;
  }

  /**
   * Guard placed in front of every mutating tool. Verifies the gate is
   * in agent state. Semantic mutations (which bypass the engine) also
   * probe liveness with a screenshot the engine will refuse
   * (`control_taken`) once a human has taken over; coordinate mutations
   * ride the control session itself and surface the same reason from
   * the action, so they skip the probe.
   */
  async requireAgentControl(probe = true): Promise<void> {
    if (this.state !== "agent" || !this.relay.connected) {
      const err = new Error(
        this.state === "human"
          ? "a human holds control of the desktop; wait until they release it, then request control again"
          : "no control held; call control_request first",
      );
      err.name = this.state === "human" ? "HumanHasControl" : "NoControl";
      throw err;
    }
    if (!probe) return;
    try {
      await this.relay.screenshot();
    } catch (error) {
      if (relayReason(error) === "control_taken") {
        this.state = "human";
        this.ownerName = null;
        const err = new Error("a human took control of the desktop; your control session has ended");
        err.name = "HumanHasControl";
        throw err;
      }
      throw error;
    }
  }

  /** Map an adapter failure onto gate state; returns a friendly name. */
  noteFailure(error: unknown): string {
    if (error instanceof Error && error.name === "HumanHasControl") return "HUMAN_HAS_CONTROL";
    if (error instanceof Error && error.name === "NoControl") return "NO_CONTROL";
    if (relayReason(error) === "control_taken") {
      this.state = "human";
      this.ownerName = null;
      return "HUMAN_HAS_CONTROL";
    }
    if (relayReason(error) === "busy") return "HUMAN_HAS_CONTROL";
    return "ERROR";
  }
}
