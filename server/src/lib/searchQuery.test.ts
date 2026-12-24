import assert from 'node:assert/strict';
import test from 'node:test';
import { getSearchTermAliases, modelTextSearchWhere } from './searchQuery.js';

test('expands pipe fraction search terms across common notations', () => {
  const aliases = getSearchTermAliases('1/8');

  assert.ok(aliases.includes('1/8'));
  assert.ok(aliases.includes('1_8'));
  assert.ok(aliases.includes('1分'));
});

test('expands embedded pipe fraction search terms without losing surrounding model code', () => {
  const aliases = getSearchTermAliases('JCW-1/8-4');

  assert.ok(aliases.includes('JCW-1/8-4'));
  assert.ok(aliases.includes('JCW-1_8-4'));
  assert.ok(aliases.includes('JCW-1分-4'));
});

test('expands Chinese pipe size names back to fraction and filename-safe forms', () => {
  const oneFenAliases = getSearchTermAliases('1分');
  const sixFenAliases = getSearchTermAliases('6分');
  const oneInchAliases = getSearchTermAliases('1寸');

  assert.ok(oneFenAliases.includes('1/8'));
  assert.ok(oneFenAliases.includes('1_8'));
  assert.ok(sixFenAliases.includes('3/4'));
  assert.ok(sixFenAliases.includes('3_4'));
  assert.ok(oneInchAliases.includes('8分'));
});

test('expands size multiply symbols across common model-code spellings', () => {
  const symbolAliases = getSearchTermAliases('*');
  const embeddedAliases = getSearchTermAliases('10*20');

  assert.ok(symbolAliases.includes('x'));
  assert.ok(symbolAliases.includes('X'));
  assert.ok(symbolAliases.includes('叉'));
  assert.ok(symbolAliases.includes('×'));
  assert.ok(embeddedAliases.includes('10x20'));
  assert.ok(embeddedAliases.includes('10X20'));
  assert.ok(embeddedAliases.includes('10叉20'));
  assert.ok(embeddedAliases.includes('10×20'));
});

test('model text search preserves AND semantics while each term gets aliases', () => {
  const where = modelTextSearchWhere('JCW 1分') as { AND: Array<{ OR: unknown[] }> };

  assert.equal(where.AND.length, 2);
  assert.ok(JSON.stringify(where.AND[1]).includes('1_8'));
  assert.ok(JSON.stringify(where.AND[1]).includes('1/8'));
});

test('letter X inside a model code is not a size multiply symbol', () => {
  assert.deepEqual([...getSearchTermAliases('JCX-1/8')].sort(), ['JCX-1/8', 'JCX-1_8', 'JCX-1分', 'JCX-1／8'].sort());
  assert.deepEqual(getSearchTermAliases('JCX'), ['JCX']);

  const digitAliases = getSearchTermAliases('DN25X50');
  for (const expected of ['DN25x50', 'DN25*50', 'DN25×50', 'DN25叉50']) assert.ok(digitAliases.includes(expected));
  assert.ok(getSearchTermAliases('1/2 X 3/4').includes('1/2 x 3/4'));
});

test('each relation appears once per search term with all aliases folded inside', () => {
  type Term = { OR: Array<Record<string, unknown>> };
  const where = modelTextSearchWhere('JCW-1分 10*20') as { AND: Term[] };
  const relations = ['drawings', 'categoryRef', 'group'];

  // 逐别名重复关联条件会让数据库规划器吃掉数百 MB 内存：关联表每个词只出现一次
  const relationKeys = (term: Term) =>
    term.OR.map((condition) => Object.keys(condition)[0]).filter((key) => relations.includes(key ?? ''));
  assert.deepEqual(where.AND.flatMap(relationKeys).sort(), [...relations, ...relations].sort());
  assert.equal(where.AND[0].OR.length, 35);
  assert.equal(where.AND[1].OR.length, 43);

  const drawings = where.AND[0].OR.find((condition) => 'drawings' in condition) as {
    drawings: { some: { OR: unknown[] } };
  };
  assert.equal(drawings.drawings.some.OR.length, 4);
});

test('multi-term searches share an alias budget so the statement cannot balloon', () => {
  type Term = { OR: Array<Record<string, unknown>> };
  const conditionsPerTerm = (search: string) =>
    (modelTextSearchWhere(search) as { AND: Term[] }).AND.map((term) => term.OR.length);

  // 四个各自触顶（48 别名）的词：48 + 16 + 原词 + 原词，后面的词至少保留原词
  assert.deepEqual(conditionsPerTerm('1/2x1/4 1/2x1/4 1/2x1/4 1/2x1/4'), [387, 131, 11, 11]);
  // 正常的 12 词搜索（合计 55 个别名）不触发预算
  assert.deepEqual(
    conditionsPerTerm('1/2 x 1/4 3/4 x 1/8 5/8 x 7/8 3/8 x 1分'),
    [43, 43, 43, 43, 43, 35, 35, 43, 35, 35, 43, 35],
  );
});
