#!/usr/bin/env node
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { createCtx } from "../src/ctx.js";

process.exitCode = await main(process.argv.slice(2), createCtx());
