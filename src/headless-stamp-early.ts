// https://github.com/anima-research/connectome-host/issues/836
import { stampHeadlessOutput } from './headless-stamp.js';

if (process.argv.includes('--headless')) stampHeadlessOutput();
