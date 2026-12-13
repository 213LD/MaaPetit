import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../src/maapetit.css', import.meta.url), 'utf8');
const workspace = readFileSync(
  new URL('../src/components/shell/DesktopMainWorkspace.tsx', import.meta.url),
  'utf8',
);

describe('closable desktop flow tab label centering contract (Issue #407)', () => {
  it('centers closable tab labels symmetrically at rest without shifting tab width on hover', () => {
    // 12px left + 28px right = 40px horizontal padding; translating +8px at rest yields 20px / 20px visual margins
    expect(css).toMatch(/\.mp-rail-tab-closable\s*\{[^}]*position:\s*relative;[^}]*padding:\s*0 28px 0 12px;/s);
    expect(css).toMatch(/\.mp-rail-tab-closable\s*>\s*\.mp-rail-tab-label\s*\{[^}]*transform:\s*translateX\(8px\);/s);
    expect(css).toMatch(
      /\.mp-rail-tab-closable:is\(:hover,\s*:focus-within\)\s*>\s*\.mp-rail-tab-label\s*\{[^}]*transform:\s*translateX\(0\);/s,
    );
  });

  it('positions the close button out of flex flow and reveals it on hover or keyboard focus', () => {
    expect(css).toMatch(
      /\.mp-rail-tab-closable\s*>\s*\.mp-rail-tab-close\s*\{[^}]*position:\s*absolute;[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/s,
    );
    expect(css).toMatch(
      /\.mp-rail-tab-closable:is\(:hover,\s*:focus-within\)\s*>\s*\.mp-rail-tab-close\s*\{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/s,
    );
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  });

  it('applies closable alignment classes only to non-editing, non-running tabs when multiple flows exist', () => {
    expect(workspace).toContain('const canClose = canCloseFlowTab({');
    expect(workspace).toContain("canClose && 'mp-rail-tab-closable'");
    expect(workspace).toContain("instances.length > 1 && !inst.isRunning && 'mp-rail-tab-label'");
    expect(workspace).toContain('mp-rail-tab-close w-4 h-4');
  });
});
