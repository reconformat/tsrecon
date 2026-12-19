import { bzip2Cases } from './bzip2-cases.js';

bzip2Cases(async (file) => new Uint8Array(await (await fetch(`/test/data/bzip2/${file}`)).arrayBuffer()));
