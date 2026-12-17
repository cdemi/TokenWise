const complexityLevels = new Set(['routine', 'standard', 'complex']);
const taskRoles = new Set(['lead', 'child', 'regular']);

const effortLevels = new Map([
  ['none', 0],
  ['minimal', 0.15],
  ['low', 0.30],
  ['medium', 0.55],
  ['high', 0.80],
  ['veryhigh', 0.92],
  ['extrahigh', 0.92],
  ['xhigh', 0.92],
  ['max', 1],
  ['maximum', 1],
]);

const weights = {
  routine: { quality: 0.14, success: 0.24, latency: 0.21, quota: 0.27, economy: 0.32, effort: 0.22, target: 0.15 },
  standard: { quality: 0.38, success: 0.24, latency: 0.14, quota: 0.21, economy: 0.20, effort: 0.24, target: 0.55 },
  complex: { quality: 0.83, success: 0.25, latency: 0.06, quota: 0.14, economy: 0.02, effort: 0.30, target: 0.92 },
};

const routingGoals = {
  routine: 'favoring lower effort, latency, and quota use',
  standard: 'balancing quality, latency, and quota use',
  complex: 'prioritizing quality and reasoning effort',
};

const complexWork = /\b(?:architect(?:ure)?|redesign|migrat(?:e|ion)|deadlock|race condition|concurren\w*|root cause|security audit|threat model|distributed systems?|prove|multi[- ]step)\b/i;
const finalReviewWork = /\b(?:final (?:code |security |quality )?review|review (?:the )?final (?:changes?|diff|patch|implementation))\b/i;
const routineWork = /\b(?:rename|format|reformat|spellcheck|typos?|sort|extract|translate|list|summariz[es]|convert|one[- ]line)\b/i;
const codingWork = /\b(?:code|codebase|bug|tests?|repo(?:sitory)?|refactor|functions?|classes?|API|implement|source files?|SQL|JavaScript|TypeScript|Python)\b/i;
const imageInput = /!\[[^\]]*\]\([^)]+\)|data:image\/|(?:attached|provided|uploaded|this)\s+(?:image|screenshot|photo|diagram)\b|\b(?:describe|inspect|analy[sz]e|read)\s+(?:the|an?|this)\s+(?:image|screenshot|photo)\b/i;
const toolAction = /\b(?:use (?:the )?(?:tools?|terminal|browser|shell)|search the web|browse the web|run (?:the |our )?(?:tests?|test suite|build|command)|edit (?:the |these )?files|make (?:the )?(?:code|file) changes)\b/i;
const explicitReasoning = /\b(?:use|enable|require)\s+(?:extended |deep |advanced )?(?:reasoning|thinking)\b/i;

export function inferTask(prompt, task) {
  const text = typeof prompt === 'string' ? prompt : '';
  const instructions = text.split('```', 1)[0].trim();
  const role = taskRoles.has(task.role) ? task.role : 'regular';
  const finalReview = role !== 'child' && (task.finalReview === true || finalReviewWork.test(instructions));
  let complexity = 'standard';

  if (finalReview || complexWork.test(instructions) || instructions.length >= 2_500) {
    complexity = 'complex';
  } else if (instructions.length > 0 && instructions.length <= 300 && routineWork.test(instructions)) {
    complexity = 'routine';
  }
  if (complexityLevels.has(task.complexity)) complexity = task.complexity;

  // Only short prompts can use a model with unreported context. A structured
  // context hint is a floor; it cannot shrink the estimated input already present.
  const estimatedContext = text.length >= 12_000 ? Math.ceil(text.length / 3) : 0;
  const statedContext = Number.isFinite(task.context) ? Math.max(0, Math.ceil(task.context)) : 0;
  return {
    complexity,
    role,
    ...(finalReview ? { finalReview } : {}),
    domain: codingWork.test(instructions) || /```(?:js|ts|python|sql|bash|csharp)\b/i.test(text) ? 'coding' : 'general',
    image: task.image === true || imageInput.test(text),
    tools: task.tools === true || (!/^how (?:do|can|should) I\b/i.test(instructions) && toolAction.test(instructions)),
    context: Math.max(estimatedContext, statedContext),
    reasoning: task.reasoning === true || explicitReasoning.test(instructions),
  };
}

export function clamp(value, min = 0, max = 1) {
  return Math.min(max, Math.max(min, value));
}

export function effortOf(variant) {
  return typeof variant === 'string' ? effortLevels.get(variant.toLowerCase().replace(/[\s_-]/g, '')) : undefined;
}

export function supportsReasoning(model, variants) {
  return model.reasoning === true
    || (model.reasoning !== false && variants.some((variant) => effortOf(variant) > 0));
}

function evidenceFor(model, variant, task, observations, now, options) {
  const benchmark = typeof model.benchmark?.source === 'string' && model.benchmark.source.trim()
    ? model.benchmark
    : {};
  const isRatio = (value) => Number.isFinite(value) && value >= 0 && value <= 1;
  // Shrink unknown benchmark dimensions toward a conservative prior rather than
  // extrapolating one benchmark, or mistaking a missing result for a zero.
  const codingWeight = task.domain === 'coding' ? 0.75 : 0.25;
  const codingBenchmark = isRatio(benchmark.coding) ? benchmark.coding : undefined;
  const reasoningBenchmark = isRatio(benchmark.reasoning) ? benchmark.reasoning : undefined;
  const benchmarkQuality = codingWeight * (codingBenchmark ?? 0.48)
    + (1 - codingWeight) * (reasoningBenchmark ?? 0.48);
  const outputTokens = task.complexity === 'complex' ? 750 : 250;
  const benchmarkLatency = Number.isFinite(benchmark.latencyMs) && benchmark.latencyMs > 0 ? benchmark.latencyMs : undefined;
  const generationLatency = Number.isFinite(benchmark.tokensPerSecond) && benchmark.tokensPerSecond > 0
    ? 1000 * outputTokens / benchmark.tokensPerSecond
    : undefined;
  const latencyPrior = ((benchmarkLatency ?? 0) + (generationLatency ?? 0)) || 4_000;

  let successWeight = 0;
  let successSum = 0;
  let qualityWeight = 0;
  let qualitySum = 0;
  let latencyWeight = 0;
  let latencySum = 0;
  for (const observation of observations) {
    if (!Number.isFinite(observation.at) || typeof observation.ok !== 'boolean') continue;
    const age = now - observation.at;
    if (age < 0 || age > options.observationMaxAgeMs) continue;
    const variantWeight = observation.variant === variant ? 1 : observation.variant == null ? 0.75 : 0.25;
    const recency = 1 - 0.75 * (age / Math.max(1, options.observationMaxAgeMs));
    const weight = variantWeight * recency;
    successWeight += weight;
    if (!observation.ok) continue;

    successSum += weight;
    if (isRatio(observation.quality)) {
      qualityWeight += weight;
      qualitySum += weight * observation.quality;
    }
    if (Number.isFinite(observation.latencyMs) && observation.latencyMs > 0) {
      latencyWeight += weight;
      latencySum += weight * Math.log1p(observation.latencyMs);
    }
  }

  // Geometric smoothing keeps one slow request from swamping the latency score.
  const latency = Math.expm1((2 * Math.log1p(latencyPrior) + latencySum) / (2 + latencyWeight));
  return {
    benchmarkSource: benchmark.source,
    codingBenchmark,
    reasoningBenchmark,
    benchmarkLatency,
    generationLatency,
    success: (3.4 + successSum) / (4 + successWeight),
    quality: (2 * benchmarkQuality + qualitySum) / (2 + qualityWeight),
    latency,
    successWeight,
    qualityWeight,
    latencyWeight,
  };
}

export function scoreRoute(model, variant, task, quota, observations, options, now, { reasoningCapable, speedAlias }) {
  const weight = weights[task.complexity];
  const evidence = evidenceFor(model, variant, task, observations, now, options);
  const effort = effortOf(variant);
  // Labels outside the recognized effort scale are still selectable, with no
  // assumed speed, cost, or quality benefit. An unadvertised default is neutral.
  const effortFit = effort == null ? 0.69 : 1 - Math.abs(weight.target - effort);

  const price = model.price;
  const priceKnown = Number.isFinite(price?.input) && price.input >= 0
    && Number.isFinite(price?.output) && price.output >= 0;
  const blendedPrice = priceKnown ? 0.75 * price.input + 0.25 * price.output : options.unknownPriceUsdPerMillion;
  const multiplierKnown = Number.isFinite(model.multiplier) && model.multiplier > 0;
  const multiplier = multiplierKnown ? model.multiplier : 1;
  const unpricedSpeedAlias = speedAlias && !priceKnown;
  // A peak multiplier alone does not establish a speed alias's base price.
  // Give its name no speed benefit and prefer its ordinary sibling at parity.
  const aliasUncertainty = unpricedSpeedAlias ? 1 : 0;
  const economy = 1 / (1 + Math.log1p(blendedPrice * multiplier) + Math.max(0, multiplier - 1) + aliasUncertainty);
  const latencyScore = 1 / (1 + evidence.latency / 3_000);
  const reasoningBonus = task.complexity === 'complex' && reasoningCapable ? 0.04 : 0;
  const score = weight.quality * evidence.quality
    + weight.success * evidence.success
    + weight.latency * latencyScore
    + weight.quota * quota.health
    + weight.economy * economy
    + weight.effort * effortFit
    + reasoningBonus;

  const reasons = [
    `Routing a ${task.complexity} ${task.role} task, ${routingGoals[task.complexity]}.`,
    `Lowest current quota is ${quota.lowest.remainingPercent}% (${quota.lowest.label}); required reserve is ${quota.reserve}%, reset is ${new Date(quota.lowest.resetAt).toISOString()}.`,
  ];
  if (quota.burn > 0) {
    reasons.push(`Same-window usage history projects ${Math.round(quota.projectedRemaining)}% in the tightest projected window (${quota.projectedLabel}) before reset or the burn forecast horizon.`);
  }
  if (variant !== undefined) reasons.push(`Advertised variant: ${variant}.`);
  const benchmarkSignals = [];
  if (evidence.codingBenchmark !== undefined) benchmarkSignals.push(`coding ${Math.round(evidence.codingBenchmark * 100)}%`);
  if (evidence.reasoningBenchmark !== undefined) benchmarkSignals.push(`reasoning ${Math.round(evidence.reasoningBenchmark * 100)}%`);
  if (evidence.benchmarkLatency !== undefined || evidence.generationLatency !== undefined) benchmarkSignals.push('measured speed');
  if (benchmarkSignals.length) reasons.push(`Benchmark evidence: ${benchmarkSignals.join(', ')} (${evidence.benchmarkSource}).`);
  if (evidence.successWeight > 0) {
    const observed = [`reliability (smoothed ${Math.round(evidence.success * 100)}%)`];
    if (evidence.qualityWeight > 0) observed.push(`quality (${Math.round(evidence.quality * 100)}% estimate)`);
    if (evidence.latencyWeight > 0) observed.push(`latency (${Math.round(evidence.latency)} ms estimate)`);
    reasons.push(`Recent observations inform ${observed.join(', ')}.`);
  }
  const costReason = priceKnown
    ? `Using catalog list price as a comparison signal; route is through the confirmed subscription${multiplierKnown ? ` (×${multiplier} peak multiplier)` : ''}.`
    : `List price is unreported; using a conservative comparison estimate${multiplierKnown ? ` (×${multiplier} peak multiplier)` : ''}.`;
  reasons.push(unpricedSpeedAlias ? `${costReason} This speed alias has uncertain quota cost.` : costReason);
  return { score, reasons };
}
