/**
 * The server's own TypeScript, for the plain tools in scripts/. Node strips the types itself from
 * version 22.18 on, so a tool imports src/liveLocal.ts (and the like) as it is: no install, no
 * build. Only a module that imports no other file of the server at run time loads this way (Node
 * does not turn "./x.js" into "./x.ts"); the modules the tools load are kept so, and a test loads
 * each of them with plain Node.
 */

/** The module src/<file> of the server; on a Node too old to load it, says so and exits. */
export async function serverModule(file) {
  try {
    return await import(new URL(`../../src/${file}`, import.meta.url).href);
  } catch (e) {
    if (e?.code !== "ERR_UNKNOWN_FILE_EXTENSION") throw e;
    console.error(`this command needs Node 22.18 or newer (this is ${process.version})`);
    process.exit(1);
  }
}
