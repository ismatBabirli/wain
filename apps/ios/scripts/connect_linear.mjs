// Connects a Linear key, read on stdin so it stays off the process list, to a
// wain-serve (`connect_linear`), and prints the workspace the server read.
//   node scripts/connect_linear.mjs ws://127.0.0.1:47191 <token> < <file holding the key>
const [url, token] = process.argv.slice(2);
let key = "";
for await (const chunk of process.stdin) key += chunk;
const ws = new WebSocket(url);
ws.onopen = () => ws.send(JSON.stringify({ v: 1, token }));
ws.onmessage = ({ data }) => {
  const frame = JSON.parse(data);
  if (frame.version !== undefined) ws.send(JSON.stringify({ id: 1, cmd: "connect_linear", args: { key: key.trim() } }));
  if (frame.id !== 1) return;
  console.log(frame.err ? `refused: ${frame.err}` : `workspace: ${JSON.stringify(frame.ok.linearWorkspace)}`);
  ws.close();
};
