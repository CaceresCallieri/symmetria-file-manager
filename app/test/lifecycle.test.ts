import { describe, expect, it } from "vitest";

import { createResidency, handleResidentClose, hideResidentWindow } from "../src/main/lifecycle.ts";

/**
 * Whether the window may die.
 *
 * Review asked for this file by name: the module's own header says it was split
 * out of `index.ts` because "a decision is worth being able to test without
 * launching an application", and until now its only coverage was indirect,
 * through a probe inside a real Electron launch.
 *
 * The second test is the one that matters. Intercepting the window's close is
 * what makes the tabs, cursor and scroll survive — but an interception with no
 * way out makes the process unkillable by the ordinary route, so
 * `systemctl --user stop` would hang and only a SIGKILL would end it. That is a
 * worse defect than the one being fixed, and it is invisible until somebody
 * tries to stop the service.
 */
describe("createResidency", () => {
  it("hides on close while the program is meant to keep running", () => {
    expect(createResidency().shouldHideOnClose()).toBe(true);
  });

  it("stops intercepting once a deliberate quit has begun", () => {
    const residency = createResidency();

    residency.beginQuit();

    expect(residency.shouldHideOnClose()).toBe(false);
  });

  it("does not un-quit", () => {
    // `beginQuit` is one-way on purpose: a quit that could be cancelled halfway
    // would leave the close handler guessing which half it is in.
    const residency = createResidency();

    residency.beginQuit();
    residency.beginQuit();

    expect(residency.shouldHideOnClose()).toBe(false);
  });

  it("keeps two instances independent", () => {
    // They hold their own state rather than sharing a module-level flag, which
    // is what makes the module safe to import from more than one place.
    const first = createResidency();
    const second = createResidency();

    first.beginQuit();

    expect(second.shouldHideOnClose()).toBe(true);
  });

  it("cancels active work before hiding on both native close and hide IPC", () => {
    const events: string[] = [];
    const window = {
      destroyed: false,
      isDestroyed() {
        return this.destroyed;
      },
      hide() {
        events.push("hide");
      },
    };
    const residency = createResidency();
    const closeEvent = {
      prevented: false,
      preventDefault() {
        this.prevented = true;
        events.push("preventDefault");
      },
    };

    handleResidentClose(residency, window, closeEvent, () => events.push("cancel"));
    expect(closeEvent.prevented).toBe(true);
    expect(events).toEqual(["preventDefault", "cancel", "hide"]);

    events.length = 0;
    hideResidentWindow(window, () => events.push("cancel"));
    expect(events).toEqual(["cancel", "hide"]);

    events.length = 0;
    residency.beginQuit();
    closeEvent.prevented = false;
    handleResidentClose(residency, window, closeEvent, () => events.push("cancel"));
    expect(closeEvent.prevented).toBe(false);
    expect(events).toEqual([]);

    window.destroyed = true;
    hideResidentWindow(window, () => events.push("cancel"));
    expect(events).toEqual([]);
  });
});
