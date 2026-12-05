// Prints the map's PASS/FAIL report. The runtime budget is measured in the browser: /game.html?validate=1
import { TrailMap } from '../src/trail/map.ts';
import { formatReport, validateTrail } from '../src/trail/validate.ts';

const checks = validateTrail(new TrailMap());
console.log(formatReport(checks));
if (checks.some((c) => c.status === 'FAIL')) process.exitCode = 1;
