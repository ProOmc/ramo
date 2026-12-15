'use strict';
const path = require('node:path');
const {stage} = require('./release-files.cjs');
const manifest = stage(path.resolve(__dirname,'..'));
console.log('Public standalone app staged from '+manifest.sourceCommit+' ('+Object.keys(manifest.files).length+' files).');
