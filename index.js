const { startBot } = require("./bot");
const { startServer } = require("./server");

(async () => {
  const runtime = { sock: null };
  startServer(runtime);
  runtime.sock = await startBot();
})();
