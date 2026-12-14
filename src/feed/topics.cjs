'use strict';
/**
 * Feed topic taxonomy and rotation. One deterministic classifier shared by
 * the collector (save/like caps, search rotation), the analyst (category
 * fields) and report selection (diversity caps, stale demotion). No model
 * calls: keyword signals over the claim/topic/application text.
 */

const CATEGORIES = Object.freeze([
	{ id: 'local-ai', label: 'Local AI' },
	{ id: 'ai-models', label: 'AI models & techniques' },
	{ id: 'hardware', label: 'PC hardware & eGPU' },
	{ id: 'gaming', label: 'Gaming & VR' },
	{ id: '3d-printing', label: '3D printing' },
	{ id: 'baking', label: 'Baking & sweets' },
	{ id: 'books', label: 'Books' },
	{ id: 'science', label: 'Science & tech' },
	{ id: 'deals', label: 'Freebies & deals' },
	{ id: 'other', label: 'Other' },
]);

const LOCAL_SIGNALS = [
	'llama.cpp', 'llama cpp', 'ollama', 'gguf', 'quantiz', 'on-device', 'on device',
	'8gb vram', 'vram', 'offload', 'local model', 'local llm', 'running locally', 'run locally',
	'mlx', 'ctransformers', 'koboldcpp', 'lm studio',
];

const CATEGORY_SIGNALS = [
	['baking', ['bake', 'baking', 'sourdough', 'recipe', 'cake', 'pastry', 'bread recipe', 'cookies', 'brownie', 'muffin']],
	['3d-printing', ['3d print', '3d-print', 'filament', 'prus', 'bambu', 'ender', 'resin print']],
	['books', ['book club', 'novel', 'reading list', 'bookTok', 'booktok', 'author interview']],
	['gaming', ['quest 3', 'meta quest', 'vrchat', 'virtual reality', 'steam deck', 'new game', 'game release', 'speedrun']],
	['deals', ['free tier', 'free credits', 'giveaway', 'discount', 'deal of', 'coupon', 'free download', 'free trial', 'price drop']],
	['hardware', ['egpu', 'graphics card', 'rtx ', 'rx ', 'gpu deal', 'laptop upgrade', 'motherboard', 'ssd deal', 'monitor arm', 'eGPU'.toLowerCase()]],
	['science', ['nasa', 'spacecraft', 'rocket launch', 'physics', 'climate study', 'biology', 'astronomers', 'fusion breakthrough']],
];

const AI_SIGNALS = [
	'model release', 'benchmark', 'transformer', 'fine-tun', 'fine tun', 'dataset', 'training run',
	'context window', 'reasoning model', 'open-weight', 'open weight', 'language model', 'llm ', 'gpt', 'Muse', 'gemini',
	'deepseek', 'mistral', 'qwen', 'llama', 'gemma', 'grok', 'diffusion model', 'agent framework',
];

// Ordered: specific known families first so "Qwen4" wins over generic patterns.
const FAMILY_PATTERNS = [
	[/\bqwen/, 'qwen'],
	[/\bllama/, 'llama'],
	[/\bmistral|\bmixtral|\bcodestral/, 'mistral'],
	[/\bgemma/, 'gemma'],
	[/\bdeepseek/, 'deepseek'],
	[/\bgpt|\bopenai|\bo[134]\b/, 'openai'],
	[/\bclaude/, 'claude'],
	[/\bgemini/, 'gemini'],
	[/\bgrok/, 'grok'],
	[/\bphi[- ]?\d/, 'phi'],
	[/\bglm[- ]?\d/, 'glm'],
	[/\bkimi\b|\bmoonshot\b/, 'kimi'],
	[/\bminimax\b/, 'minimax'],
	[/\bsolar\b.*\bmini\b|\bupstage\b/, 'solar'],
	[/\binkling\b/, 'inkling'],
	[/\bolmo\b/, 'olmo'],
	[/\bgranite\b/, 'granite'],
	[/\bcommand\s*r\b/, 'command-r'],
];

function modelFamilyOf(text) {
	const haystack = String(text || '').toLowerCase();
	for (const [pattern, family] of FAMILY_PATTERNS) if (pattern.test(haystack)) return family;
	// Generic "Name4" / "Name-4.5" style product names (e.g. "ISTA GSQ-RCO" has
	// no digit, so it stays 'other' rather than inventing a family).
	const generic = /\b([A-Z][A-Za-z]{2,12})[- ]?\d(?:\.\d)?\b/.exec(String(text || ''));
	if (generic && !LOCAL_SIGNALS.some((signal) => generic[1].toLowerCase() === signal)) return generic[1].toLowerCase();
	return 'other';
}

function classifyTopic(input = {}) {
	const text = [input.claim, input.topic, input.application, input.title, input.text, input.url, input.source_url, input.author]
		.filter(Boolean).join(' ').toLowerCase();
	const modelFamily = input.model_family || input.modelFamily || modelFamilyOf(text);
	let category = 'other';
	if (LOCAL_SIGNALS.some((signal) => text.includes(signal))) category = 'local-ai';
	else {
		for (const [id, keywords] of CATEGORY_SIGNALS) {
			if (keywords.some((keyword) => text.includes(keyword))) { category = id; break; }
		}
		if (category === 'other') {
			if (AI_SIGNALS.some((signal) => text.includes(signal)) || modelFamily !== 'other') category = 'ai-models';
		}
	}
	// A known model family with local-run signals already landed in local-ai
	// above; a known family with no local signal is a different-model topic.
	return { category, modelFamily };
}

const CLAIM_STOPWORDS = new Set(['a', 'an', 'the', 'of', 'to', 'in', 'on', 'for', 'and', 'or', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'it', 'its', 'this', 'that', 'these', 'those', 'with', 'as', 'at', 'by', 'from', 'into', 'over', 'under', 'after', 'before', 'about', 'would', 'could', 'should', 'has', 'have', 'had', 'not', 'no', 'if', 'but', 'so', 'than', 'then', 'when', 'while', 'which', 'who', 'whom', 'whose', 'what', 'where', 'why', 'how', 'all', 'any', 'both', 'each', 'few', 'more', 'most', 'other', 'some', 'such', 'only', 'own', 'same', 'too', 'very', 'can', 'will', 'just', 'now']);

/** Content tokens of a claim, for same-story detection between two records. */
function claimTokens(claim) {
	return new Set(String(claim || '').toLowerCase().replace(/[^a-z0-9. ]/g, ' ').split(/\s+/).filter((word) => word.length > 1 && !CLAIM_STOPWORDS.has(word)));
}

/** Containment of the smaller claim's tokens in the larger one's. */
function claimContainment(left, right) {
	const a = claimTokens(left);
	const b = claimTokens(right);
	if (a.size < 5 || b.size < 5) return 0;
	let shared = 0;
	for (const word of a) if (b.has(word)) shared++;
	return shared / Math.min(a.size, b.size);
}

const DIFFERENT_MODEL_QUERIES = [
	'new open weight model release benchmarks',
	'DeepSeek OR Mistral OR Gemma new model release',
	'llama.cpp OR Ollama new model support release',
	'small language model arXiv paper release',
	'MoE quantization technique new method',
	'frontier model release benchmarks comparison',
];

const BROAD_ROTATION = [
	{ category: 'hardware', query: 'eGPU graphics card laptop upgrade news' },
	{ category: 'gaming', query: 'Meta Quest VR new game release' },
	{ category: '3d-printing', query: '3D printing new filament printer news' },
	{ category: 'baking', query: 'best new baking recipe trending' },
	{ category: 'books', query: 'new book releases worth reading this week' },
	{ category: 'science', query: 'science breakthrough news today' },
	{ category: 'deals', query: 'free tier free credits giveaway tech deals' },
	{ category: 'ai-models', query: 'AI technique research breakthrough news' },
];

function dayOfYear(date) {
	const d = date instanceof Date ? date : new Date(`${String(date).slice(0, 10)}T12:00:00`);
	if (Number.isNaN(d.getTime())) return 0;
	const start = new Date(d.getFullYear(), 0, 1);
	return Math.floor((d - start) / 86400000);
}

/**
 * Deterministic per-date rotation: one different-model/technique query and
 * one broader/non-AI query, so categories cycle day to day instead of the
 * search stage only chasing whatever dominated For You.
 */
function rotationQueriesForDate(date) {
	const index = dayOfYear(date);
	return {
		differentModel: { category: 'ai-models', query: DIFFERENT_MODEL_QUERIES[index % DIFFERENT_MODEL_QUERIES.length] },
		broad: BROAD_ROTATION[(index + 3) % BROAD_ROTATION.length],
	};
}

module.exports = {
	CATEGORIES,
	classifyTopic,
	modelFamilyOf,
	claimTokens,
	claimContainment,
	rotationQueriesForDate,
	DIFFERENT_MODEL_QUERIES,
	BROAD_ROTATION,
};
