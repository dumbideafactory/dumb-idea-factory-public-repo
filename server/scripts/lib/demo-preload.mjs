/**
 * Loaded into the demo's server ahead of the server's own code (node --import, see demo.mjs).
 * Nothing of the server is changed: this gives its process the demo's clock and keeps it on
 * this computer, and does nothing else.
 *
 * The clock. With DEMO_CLOCK set (lib/demo-clock.mjs), Date reads the demo's clock: Date.now(),
 * new Date() and Date() without new. Everything the tracker times goes by them, so the server
 * sees a drive at an ordinary pace. Timers and performance.now() keep the computer's pace: they
 * say how long things take, which the demo does not change.
 *
 * The address. A server that is given a port and no address listens on 127.0.0.1 only, not on
 * every network the computer is on. The demo's keys are made up and its API needs no key.
 */
import net from "node:net";
import { demoClock, readClockSetting } from "./demo-clock.mjs";

const setting = readClockSetting(process.env.DEMO_CLOCK);
if (setting) {
  const RealDate = Date;
  const realNow = RealDate.now.bind(RealDate);
  const clock = demoClock(setting);
  const now = () => clock.now(realNow());
  // A function rather than a subclass: a date made by Node itself (a file's times) stays an
  // instance of Date, and a class that extends Date still works.
  function DemoDate(...args) {
    if (new.target === undefined) return new RealDate(now()).toString();
    return Reflect.construct(RealDate, args.length === 0 ? [now()] : args, new.target);
  }
  DemoDate.prototype = RealDate.prototype;
  // Date.UTC and Date.parse, from Date itself.
  Object.setPrototypeOf(DemoDate, RealDate);
  DemoDate.now = now;
  globalThis.Date = DemoDate;
}

const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  const [first, second] = args;
  if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
    // listen(port), listen(port, callback) and listen(port, backlog, callback): no address given.
    if (typeof second !== "string") args.splice(1, 0, "127.0.0.1");
  } else if (first !== null && typeof first === "object" && first.port !== undefined && first.host === undefined) {
    args[0] = { ...first, host: "127.0.0.1" };
  }
  return listen.apply(this, args);
};
