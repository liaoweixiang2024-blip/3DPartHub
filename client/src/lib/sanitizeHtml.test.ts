import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { shouldForceNoopener } from './sanitizeHtml';

describe('shouldForceNoopener', () => {
  it('forces noopener for every target that opens a new browsing context', () => {
    for (const target of ['_blank', '_BLANK', '_Blank', ' _blank ', '_new', 'preview-window']) {
      assert.equal(shouldForceNoopener(target), true, target);
    }
  });

  it('leaves same-window targets alone', () => {
    for (const target of [null, '', '   ', '_self', '_SELF', '_Parent', ' _top ']) {
      assert.equal(shouldForceNoopener(target), false, String(target));
    }
  });
});
