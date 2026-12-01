// Imported FIRST by every test file that launches a real browser with PLAYWRIGHT_MCP_TEST_BROWSER=1.
// Under a TMPDIR too long for Chrome's singleton socket (./socket-path.mjs) every launch aborts, and a
// file whose launch failed could leave a handle open and never exit, stalling the whole gate. So such a
// file fails at once, at import, with the cause and the fix, and returns.
import { socketPathProblem } from './socket-path.mjs';

const BROWSER_TESTS = (process.env.E2E_PROOF_MCP_TEST_BROWSER ?? process.env.PLAYWRIGHT_MCP_TEST_BROWSER) === '1';
const why = BROWSER_TESTS ? socketPathProblem() : null;
if (why) throw new Error(why);
