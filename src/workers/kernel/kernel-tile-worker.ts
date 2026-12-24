// Stays alive between runs so that starting a run costs a message, not a
// thread, a compile and a mesh copy.
import { KernelTileRunner } from './kernel-tile-runner';
import type { KernelTileRequest, KernelTileResponse } from './tile-messages';

const post = self.postMessage.bind(self) as (message: KernelTileResponse, transfer: Transferable[]) => void;
const runner = new KernelTileRunner(post);

self.onmessage = (event: MessageEvent<KernelTileRequest>) => runner.handle(event.data);
