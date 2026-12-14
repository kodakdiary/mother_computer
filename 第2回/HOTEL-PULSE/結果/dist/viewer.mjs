import { createPresentation } from "./presentation.mjs";
import { createShowSync } from "./show-sync.mjs";

const waiting = document.querySelector("#waiting");
const connection = document.querySelector("#show-connection");
const presentation = createPresentation({ root: document.querySelector("#presentation") });

const sync = createShowSync({
  onNewShow(show) {
    presentation.start(show.snapshot, { shared: true, showId: show.id });
  },
  onFrame(frame) {
    waiting.hidden = frame.scene !== "waiting";
    presentation.seekShared(frame);
  },
  onWaiting() {
    presentation.close();
    waiting.hidden = false;
  },
  onConnection(connected) {
    connection.hidden = connected;
  },
});

sync.start();
