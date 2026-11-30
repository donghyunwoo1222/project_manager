import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRepo } from '../src/github.js';

test('parseRepo: 링크와 owner/name을 같은 형태로 만든다', () => {
  for (const s of [
    'donghyunwoo1222/project_manager',
    ' https://github.com/donghyunwoo1222/project_manager ',
    'https://github.com/donghyunwoo1222/project_manager.git',
    'github.com/donghyunwoo1222/project_manager/issues/1?x=1',
    'https://www.github.com/donghyunwoo1222/project_manager/',
  ]) assert.equal(parseRepo(s), 'donghyunwoo1222/project_manager', s);
});

test('parseRepo: 잘못된 입력은 null', () => {
  for (const s of ['', 'abc', '../x', 'a/..', 'a/b c', 'https://example.com/a/b', 'github.com/a', null]) assert.equal(parseRepo(s), null, String(s));
});
