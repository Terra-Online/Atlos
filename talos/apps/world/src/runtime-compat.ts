// The graphics API and these JavaScript features ship independently.
import { ensureStreamIteration } from './stream-iteration.ts';
import 'core-js/stable/data-view/get-float16.js';
import 'core-js/stable/data-view/set-float16.js';
import 'core-js/stable/array/to-sorted.js';
import 'core-js/stable/array/to-spliced.js';
import 'core-js/stable/iterator/map.js';
import 'core-js/stable/iterator/some.js';
import 'core-js/stable/iterator/to-array.js';
import 'core-js/stable/map/get-or-insert-computed.js';
import 'core-js/stable/map/group-by.js';
import 'core-js/stable/promise/with-resolvers.js';
import 'core-js/stable/set/is-subset-of.js';
import 'core-js/stable/typed-array/from-base64.js';
import 'core-js/stable/weak-map/get-or-insert-computed.js';

ensureStreamIteration();
