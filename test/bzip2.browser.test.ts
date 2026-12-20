// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { bzip2Cases } from './bzip2-cases.js';

bzip2Cases(async (file) => new Uint8Array(await (await fetch(`/test/data/bzip2/${file}`)).arrayBuffer()));
