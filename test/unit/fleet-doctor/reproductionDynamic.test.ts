import { readGolden } from '../../../packages/reliability-bench/src/fleetDoctor/reproduction';
import { replayEpisodes } from './reproductionReplay';

replayEpisodes(readGolden(), ['S4', 'S5']);
