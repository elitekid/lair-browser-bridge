import { ensureAttached, send } from "../cdp";
import { humanKeyEvent, humanMouseEvent } from "../compute/input";
import { M, type Handlers } from "../protocol";

type Work = () => Promise<unknown>;
type InputQueue = { tail: Promise<void>; generation: number; pendingMove?: { work: Work } };

export function input() {
  const queues = new Map<number, InputQueue>();
  let generation = 0;

  function enqueue(id: number, work: Work, move = false) {
    const queue: InputQueue = queues.get(id) ?? { tail: Promise.resolve(), generation: 0 };
    if (move && queue.pendingMove) {
      queue.pendingMove.work = work;
      return;
    }
    const job = { work };
    queue.pendingMove = move ? job : undefined;
    const globalGeneration = generation;
    const tabGeneration = queue.generation;
    const current = () => generation === globalGeneration && queue.generation === tabGeneration;
    const task = queue.tail.then(async () => {
      if (!current()) return;
      if (queue.pendingMove === job) queue.pendingMove = undefined;
      await ensureAttached(id, () => !current());
      if (current()) await job.work();
    }).catch(error => { if (current()) console.warn(error); });
    queue.tail = task;
    queues.set(id, queue);
    void task.then(() => { if (queue.tail === task) queues.delete(id); });
  }

  function cancelTab(id: number) {
    const queue = queues.get(id);
    if (!queue) return;
    queue.generation++;
    queue.pendingMove = undefined;
  }
  function cancelAll() {
    generation++;
    for (const queue of queues.values()) queue.pendingMove = undefined;
  }

  const events: Handlers["events"] = {
    [M.inputMouse]: p => enqueue(p.tabId, () => send(p.tabId, "Input.dispatchMouseEvent", humanMouseEvent(p)), p.kind === "move"),
    [M.inputKey]: p => enqueue(p.tabId, () => send(p.tabId, "Input.dispatchKeyEvent", humanKeyEvent(p))),
    [M.inputText]: p => enqueue(p.tabId, () => send(p.tabId, "Input.insertText", { text: p.text })),
  };
  return { events, cancelTab, cancelAll };
}
