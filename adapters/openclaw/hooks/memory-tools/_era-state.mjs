// Read and publish the immutable legacy era generation.
import {
    closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdtempSync,
    openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';

const pointer = '.era-current';
const members = ['era-summary.md', 'era-summary.meta.json', 'live-state.json'];
const stageName = /^\.era-stage\.[A-Za-z0-9]{8}$/;
const generationName = /^\.era-gen\.[A-Za-z0-9]{8}$/;
const blockName = /^\.era-block\.[A-Za-z0-9]{8}$/;

function generation(root, name, pattern = generationName) {
    if (!pattern.test(name)) throw new Error('invalid era directory name');
    const target = join(root, name);
    if (!lstatSync(target).isDirectory()) throw new Error('invalid era generation directory');
    return target;
}

function withFile(path, flags, use) {
    const fd = openSync(path, flags | constants.O_NOFOLLOW, 0o600);
    try {
        return use(fd);
    } finally {
        closeSync(fd);
    }
}

function selected(root) {
    let name;
    try {
        name = withFile(join(root, pointer), constants.O_RDONLY | constants.O_NONBLOCK, fd => {
            if (!fstatSync(fd).isFile()) throw new Error('invalid era manifest');
            const bytes = Buffer.alloc(64);
            const size = readSync(fd, bytes, 0, bytes.length, null);
            return bytes.subarray(0, size).toString('utf8').replace(/\n$/, '');
        });
    } catch (error) {
        if (error.code === 'ENOENT') return root;
        throw error;
    }
    const target = generation(root, name);
    for (const member of members) {
        if (!lstatSync(join(target, member)).isFile()) throw new Error('invalid era generation member');
    }
    return target;
}

function snapshot(root) {
    // A writer may prune a previously selected generation between the
    // manifest read and either file open. Retry the complete read in that case.
    for (let attempt = 0; ; attempt++) {
        try {
            const target = selected(root);
            const state = JSON.parse(readFileSync(join(target, 'live-state.json'), 'utf8'));
            const file = join(target, 'era-summary.md');
            const summary = target === root && !existsSync(file) ? '' : readFileSync(file, 'utf8');
            return { state, summary };
        } catch (error) {
            if (error.code !== 'ENOENT' || attempt === 4) throw error;
        }
    }
}

function predecessors(root) {
    const prior = selected(root);
    if (prior === root) return [];
    let history = [];
    try {
        history = withFile(join(prior, '.era-history'), constants.O_RDONLY | constants.O_NONBLOCK, fd => {
            const info = fstatSync(fd);
            if (!info.isFile() || info.size > 64) throw new Error('invalid era history file');
            return readFileSync(fd, 'utf8').split('\n').filter(Boolean);
        });
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    const lineage = [basename(prior), ...history];
    if (history.length > 3 || new Set(lineage).size !== lineage.length ||
        !lineage.every(name => generationName.test(name))) throw new Error('invalid era history');
    return lineage;
}

function prune(root, current, lineage, activeBlock) {
    const keep = new Set([current, ...lineage.slice(0, 3), activeBlock]);
    const evicted = new Set(lineage.slice(3));
    const abandonedBefore = Date.now() - 24 * 60 * 60 * 1000;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (keep.has(entry.name)) continue;
        const isEraDirectory = entry.isDirectory() &&
            (generationName.test(entry.name) || stageName.test(entry.name) || /^\.era-pointer\.[A-Za-z0-9]{6}$/.test(entry.name));
        const isEraBlock = entry.isFile() && blockName.test(entry.name);
        if (!isEraDirectory && !isEraBlock) continue;
        const file = join(root, entry.name);
        if (evicted.has(entry.name) || lstatSync(file).mtimeMs < abandonedBefore) {
            rmSync(file, { recursive: entry.isDirectory() });
        }
    }
}

function render(root, name) {
    if (!blockName.test(name)) throw new Error('invalid staged live block name');
    const file = join(root, name);
    withFile(file, constants.O_RDONLY | constants.O_NONBLOCK, fd => {
        if (!fstatSync(fd).isFile()) throw new Error('invalid staged live block');
        const block = readFileSync(fd, 'utf8');
        const markers = [...block.matchAll(/^<!-- IO_LIVE_(START|END) -->(?=\r?$)/gm)];
        if (markers.length !== 2 || markers[0][1] !== 'START' || markers[1][1] !== 'END' ||
            markers[0].index !== 0 || block.slice(markers[1].index + markers[1][0].length).trim()) {
            throw new Error('generated projection requires exactly one ordered live marker pair');
        }
    });
    renameSync(file, join(root, '.brain-live.md'));
}

function syncDirectory(path) {
    withFile(path, constants.O_RDONLY | constants.O_DIRECTORY, fsyncSync);
}

function publish(root, target, activeBlock) {
    if (activeBlock !== undefined && !blockName.test(activeBlock)) throw new Error('invalid active live block name');
    const entries = readdirSync(target);
    if (entries.length !== members.length || entries.some(entry => !members.includes(entry))) {
        throw new Error('unexpected contents in era staging directory');
    }
    for (const member of members) {
        withFile(join(target, member), constants.O_RDONLY | constants.O_NONBLOCK, fd => {
            if (!fstatSync(fd).isFile()) throw new Error('invalid era generation member');
            if (member.endsWith('.json')) {
                const value = JSON.parse(readFileSync(fd, 'utf8'));
                if (!value || typeof value !== 'object' || Array.isArray(value)) {
                    throw new Error('era metadata and state must be JSON objects');
                }
            }
            fsyncSync(fd);
        });
    }
    const lineage = predecessors(root);
    const history = lineage.slice(0, 3).join('\n');
    withFile(join(target, '.era-history'), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, fd => {
        writeFileSync(fd, history ? history + '\n' : '');
        fsyncSync(fd);
    });
    syncDirectory(target);
    const next = join(root, basename(target).replace('.era-stage.', '.era-gen.'));
    let scratch;
    let moved = false;
    let switched = false;
    try {
        // Move out of the writable staging namespace before selection.
        if (existsSync(next)) throw new Error('era generation already exists');
        renameSync(target, next);
        moved = true;
        syncDirectory(root);
        scratch = mkdtempSync(join(root, '.era-pointer.'));
        const pending = join(scratch, 'manifest');
        withFile(pending, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, fd => {
            writeFileSync(fd, basename(next) + '\n');
            fsyncSync(fd);
        });
        // Both directories are on the same filesystem. Only this rename
        // changes what a reader sees. A failed post-switch sync still leaves
        // the complete selected generation in place.
        renameSync(pending, join(root, pointer));
        switched = true;
        syncDirectory(root);
    } finally {
        if (moved && !switched) rmSync(next, { recursive: true });
        if (scratch) rmSync(scratch, { recursive: true });
    }
    try {
        prune(root, basename(next), lineage, activeBlock);
    } catch (error) {
        console.error('era retention:', error.message);
    }
}

try {
    const [, , memory, command, name, activeBlock] = process.argv;
    const root = realpathSync(memory);
    if (command === 'selected') {
        console.log(selected(root));
    } else if (command === 'snapshot') {
        console.log(JSON.stringify(snapshot(root)));
    } else if (command === 'render') {
        render(root, name);
    } else if (command === 'discard') {
        if (stageName.test(name) && existsSync(join(root, name))) {
            rmSync(generation(root, name, stageName), { recursive: true });
        }
    } else if (command === 'validate-stage') {
        generation(root, name, stageName);
    } else if (command === 'publish') {
        publish(root, generation(root, name, stageName), activeBlock);
    } else {
        throw new Error('unknown era operation');
    }
} catch (error) {
    console.error('era state:', error.message);
    process.exitCode = 1;
}
