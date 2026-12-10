import { expect, type Page } from '@playwright/test';

/**
 * WebGL renderer checks, for specs that must run on the host GPU (a WebGL game, a
 * canvas-heavy app): a GPU-only bug never shows on SwiftShader, so such a spec
 * should fail loudly when it is not on the GPU rather than pass on the wrong one.
 *
 * Run the suite with E2E_PROOF_MCP_GPU=1 (see playwright.config.ts GPU) on a host
 * with a usable GPU. Example:
 *
 *   import { test } from '../fixture';
 *   import { expectHardwareWebGL } from './helpers/webgl';
 *   import { GPU } from '../playwright.config';
 *
 *   test('the WebGL look draws on the real GPU', async ({ page }) => {
 *     test.skip(!GPU, 'set E2E_PROOF_MCP_GPU=1 to run on the host GPU');
 *     await page.goto('/');
 *     await expectHardwareWebGL(page);
 *     // ...switch to the WebGL view and assert what it draws
 *   });
 */

/** Software rasterisers: Chrome's SwiftShader, Mesa's llvmpipe and softpipe. */
const SOFTWARE = /SwiftShader|llvmpipe|softpipe/i;

/**
 * UNMASKED_RENDERER_WEBGL in `page` (the plain RENDERER when the debug extension is
 * absent), or null when the page cannot make a WebGL context at all. Read on a fresh
 * canvas, so the page's own canvases are untouched.
 */
export async function webglRenderer(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl');
    if (!gl) return null;
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    return String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  });
}

/** Whether a renderer string names a software rasteriser, not a GPU. */
export function isSoftwareRenderer(renderer: string): boolean {
  return SOFTWARE.test(renderer);
}

/**
 * Fail unless `page` renders WebGL on a hardware GPU. The two failures say
 * different things: no WebGL at all means the GPU flags are on with no usable GPU
 * behind them; a software renderer means the flags are off (E2E_PROOF_MCP_GPU unset).
 * Returns the renderer string for the test to log.
 */
export async function expectHardwareWebGL(page: Page): Promise<string> {
  const renderer = await webglRenderer(page);
  expect(renderer, 'no WebGL: GPU flags without a usable GPU (no render node this user can open, or no 3D driver)').not.toBeNull();
  expect(isSoftwareRenderer(renderer!), `software WebGL renderer "${renderer}": set E2E_PROOF_MCP_GPU=1 to use the host GPU`).toBe(false);
  return renderer!;
}
