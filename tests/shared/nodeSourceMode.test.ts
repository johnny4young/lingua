import { describe, expect, it } from 'vitest';
import { sourceLooksCommonJs, sourceRequiresModuleInput } from '../../src/shared/nodeSourceMode';

describe('sourceRequiresModuleInput', () => {
  it.each([
    ['import fs from "node:fs";'],
    ['export const a = 1;'],
    ['export default 1;'],
    ['export * from "./a.js";'],
    ['const data = await fetch("https://example.com");'],
    ['console.log(import.meta.url);'],
    ['if (ready) { await start(); }'],
    ['for await (const chunk of stream) {}'],
    ['await using handle = open();'],
  ])('asks for module input: %s', source => {
    expect(sourceRequiresModuleInput(source)).toBe(true);
  });

  it.each([
    ['const fs = require("node:fs");'],
    ['async function main() { await work(); }\nmain();'],
    ['const run = async () => { for await (const x of y) {} };'],
    ['const load = () => import("./lazy.js");'],
    ['const broken = ;'],
    ['const typed: number = 1;'],
  ])('leaves script input alone: %s', source => {
    expect(sourceRequiresModuleInput(source)).toBe(false);
  });
});

describe('sourceLooksCommonJs', () => {
  it.each([
    ['const fs = require("node:fs");', true],
    ['module.exports = {};', true],
    ['exports.run = () => {};', true],
    ['console.log(__dirname, __filename);', true],
    ['import fs from "node:fs";', false],
    ['const required = 1;', false],
  ])('%s -> %s', (source, expected) => {
    expect(sourceLooksCommonJs(source)).toBe(expected);
  });
});
