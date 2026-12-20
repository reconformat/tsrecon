#!/usr/bin/env node
// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { main } from './scenario.js';

process.exitCode = await main(
  process.argv.slice(2),
  (text) => process.stdout.write(text),
  (text) => process.stderr.write(text),
);
