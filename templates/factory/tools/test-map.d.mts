/**
 * Writes down which source files the browser ran in a test, for `factory check` (it sets FACTORY_TEST_MAP; without it this does nothing).
 * Call it in a fixture every test has: `const done = await testMap(page, testInfo); await use(…); await done();`
 * A test that opens a browser context of its own calls it for a page of that one too.
 */
export function testMap(page: object, testInfo: object, options?: { wait?: number }): Promise<() => Promise<void>>;
