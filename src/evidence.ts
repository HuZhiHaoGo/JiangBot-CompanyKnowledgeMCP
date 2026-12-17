import type { EvidenceSynonym } from './contracts.ts';

const words = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const regionsZh = new Intl.DisplayNames('zh-CN', { type: 'region', fallback: 'none' });
const regionsEn = new Intl.DisplayNames('en', { type: 'region', fallback: 'none' });
const regions = new Map<string, string[]>();
for (let first = 65; first <= 90; first++) {
  for (let second = 65; second <= 90; second++) {
    const code = String.fromCharCode(first, second);
    const names = [regionsZh.of(code), regionsEn.of(code)].filter((name): name is string => Boolean(name));
    if (!names.length) continue;
    const canonical = new Intl.Locale(`und-${code}`).region ?? code;
    regions.set(canonical, [...new Set([...(regions.get(canonical) ?? []), ...names.map(normalize)])]);
  }
}
const provinces = '北京 天津 上海 重庆 河北 山西 辽宁 吉林 黑龙江 江苏 浙江 安徽 福建 江西 山东 河南 湖北 湖南 广东 海南 四川 贵州 云南 陕西 甘肃 青海 台湾 内蒙古 广西 西藏 宁夏 新疆 香港 澳门'.split(' ')
  .map(name => [name]);
const provincialNames = new Set(provinces);

// 排除问句结构和泛称。业务词和库名无需维护在客户端。
const filler = new Set('请问 帮我 请帮 根据 关于 相关 有关 公司 本公司 股份 本地 内部 知识库 文档 资料 信息 内容 条款 依据 一般 通常 常见 可能 具体 对应 地区 国家 哪些 什么 多少 怎么 如何 是否 为何 为什么 怎样 需要 要求 规定 有哪些 多大 今天 以及 及其 或者 还有 并且 同时 what which how many much the is are was of in for to on please average typical'.split(' '));
const lowSpecificity = new Set('问题 情况 处理 方法 方式 步骤 失败 报错 说明 概况 标准 规范 等级 水平 参数 指标 数值 requirement requirements level'.split(' '));
const connectors = new Set(['和', '与', '及', '及其', '以及', '并且', '还有', 'and']);
for (const term of ['我该', '怎么办', '分别', '比较', '对比', '能报', '回来了', '回来']) filler.add(term);

const partObject = /配置型(?:原)?材料件|配置型原材料|配置材料件|材料件变型件/u;
const travelObject = /差旅|出差|酒店|住宿|宾馆/u;
const lodging = /酒店|住宿|宾馆/u;
const expense = /报账|报销|报多少|能报|费用.{0,4}流程/u;
const amount = /上限|限额|标准|最多|封顶|多少/u;
const process = /流程|步骤|申请|审批|凭证|发票|办理|提交|填写/u;
const vendor = /供应商|采购|应付账款/u;
const accounts = /入账|账务|记账|会计凭证/u;
const cadre = /(?<!非)(?:中干|中层干部|中层管理(?:人员|干部)|中层(?=$|[\s/、，,|及与和]))/u;
const allowances = /补贴|补助|津贴|差补/u;
const cityBand = /城市(?:类别|分类|档次)|省会(?:城市)?|[一二三四]类城市/u;
const travelAmount = /(?:\d+(?:\.\d+)?|[一二三四五六七八九十百千零]+)\s*元|[¥￥]\s*\d/u;
const domesticTravel = /国内.{0,12}(?:出差|差旅|住宿)|(?:差旅|出差).{0,8}国内/u;
const overseasTravel = /(?:境外|海外|国外|港澳台|驻外).{0,18}(?:出差|差旅|补助|住宿)|(?:出差|差旅).{0,8}(?:境外|海外|国外|港澳台)/u;
const specialTravelStaff = /售后|驻外|外勤|司机|高管|实习/u;
const domesticEmployee = /(?:员工|出差人员)(?:因公)?国内(?:出差|差旅)/u;
const lodgingSchedule = /(?:住宿|酒店).{0,12}(?:标准|限额|上限)/u;
const cityScheduleRow = /(?:长沙|省会城市)[^|]{0,140}\|\s*(?:[一二三四]类(?:地区|城市)?\s*\|\s*)?\d+(?:\.\d+)?\s*\|\s*\d+(?:\.\d+)?/u;
const temperatureDevice = /光纤(?:测温|温度测量)/u;
const composition = /由[^。！？\n]{1,220}(?:组成|构成)|(?:组成部分|基本构成|结构组成|组成包括)\s*[:：包括为有]/u;

interface BusinessIntent {
  canonical: string;
  libraryHint: RegExp;
  supplement?: string;
  retainRelated?: boolean;
  verify(body: string, title: string): 'direct' | 'related' | undefined;
}

function domesticEmployeeRate(row: string, category: RegExp) {
  const subject = domesticEmployee.exec(row);
  return Boolean(subject && !specialTravelStaff.test(row.slice(0, subject.index)) && category.test(row)
    && travelAmount.test(row) && !overseasTravel.test(row));
}

function businessIntent(query: string): BusinessIntent | undefined {
  if (partObject.test(query)) {
    const state = /未创建|没有创建|没创建|尚未创建/u.test(query) ? /未创建|没有创建|没创建|尚未创建|变型件未创建/u
      : /正在工作|未发布/u.test(query) ? /正在工作|未发布/u
        : /没有配置|未找到|未查找到/u.test(query) ? /没有配置|未找到|未查找到/u : undefined;
    return { canonical: 'PLM 配置型材料件', libraryHint: /plm|配置型材料件|导图报错/u,
      verify: body => partObject.test(body) && (process.test(body) || /处理|创建|发布|报错/u.test(body))
        ? !state || state.test(body) ? 'direct' : 'related' : undefined };
  }
  if (accounts.test(query) && vendor.test(query)) {
    return { canonical: '供应商发票入账', libraryHint: /供应商结算|财务入账|会计核算|应付账款/u,
      verify: body => vendor.test(body) && accounts.test(body) && /发票|财务|会计/u.test(body) ? 'direct' : undefined };
  }
  if (temperatureDevice.test(query) && /变压器|绕组/u.test(query) && /构成|组成|几个部分/u.test(query)) {
    const product = /绕组/u.test(query) ? /绕组/u : /变压器/u;
    return { canonical: '变压器 绕组 光纤测温装置 组成 构成', libraryHint: /企业标准|光纤测温|变压器|技术标准/u,
      verify: (body, title) => {
        const source = `${title}\n${body}`;
        return temperatureDevice.test(source) && product.test(source) && composition.test(body) ? 'direct' : undefined;
      } };
  }
  if (travelObject.test(query) && cadre.test(query) && /长沙/u.test(query)
    && (allowances.test(query) || (lodging.test(query) && amount.test(query)))) {
    const specific = /伙食|误餐/u.test(query) ? /伙食|误餐|餐费/u
      : /交通/u.test(query) ? /市内交通|交通补贴|交通补助/u : lodging.test(query) ? lodging : undefined;
    const category = specific ?? /伙食|餐费|住宿|市内交通|交通补贴|交通补助|差旅补[贴助]|差补/u;
    return { canonical: '中层干部 长沙 差旅费 伙食补助 市内交通费 城市类别', libraryHint: /差旅|出差|费用报销/u,
      supplement: specific && specific !== lodging ? `长沙 国内差旅费 ${specific.test('伙食') ? '伙食补助' : '市内交通费'} 标准`
        : '长沙 湖南 省会 差旅 住宿标准 中层',
      retainRelated: true,
      verify: (body, title) => {
        const source = `${title}\n${body}`;
        if (!travelObject.test(source) || (overseasTravel.test(source) && !domesticTravel.test(source))) return;
        const rows = body.split(/[。；;\n]/u);
        if (rows.some(row => ((row.includes('长沙') || title.includes('长沙')) && (cadre.test(row) || cadre.test(title)))
          && category.test(row) && travelAmount.test(row))) return 'direct';
        const hasPolicy = rows.some(row => (cadre.test(row) || cadre.test(title)) && category.test(row));
        const hasCityBand = rows.some(row => row.includes('长沙') && cityBand.test(row));
        const hasSchedule = category.test('住宿') && lodgingSchedule.test(source) && cadre.test(body) && cityScheduleRow.test(body);
        const hasDomesticRate = rows.some(row => domesticEmployeeRate(row, category));
        if (hasPolicy || hasCityBand || hasSchedule || hasDomesticRate) return 'related';
      } };
  }
  if (travelObject.test(query) && amount.test(query) && allowances.test(query) && !overseasTravel.test(query)
    && !namedRegions(query).some(region => region !== regions.get('CN'))) {
    const multipleFees = [lodging, /伙食|误餐|餐费/u, /交通/u].filter(fee => fee.test(query)).length > 1;
    return { canonical: '国内差旅费用标准', libraryHint: /差旅|出差|费用报销/u,
      verify: (body, title) => {
        const source = `${title}\n${body}`;
        if (!domesticTravel.test(source)) return;
        const hasSchedule = lodgingSchedule.test(source) && cityScheduleRow.test(body);
        const hasRate = body.split(/[。；;\n]/u).some(row => domesticEmployeeRate(row, allowances));
        return hasSchedule || hasRate ? (multipleFees ? 'related' : 'direct') : undefined;
      } };
  }
  if (travelObject.test(query) && expense.test(query)) {
    const isLodging = lodging.test(query);
    const isLimit = isLodging && amount.test(query);
    const metric = /限额|上限|最高|封顶|最多|(?:\d|[一二三四五六七八九十百千])\s*元/u;
    return {
      canonical: isLimit ? '差旅住宿费报销限额 住宿费标准' : isLodging ? '差旅住宿费报销流程' : '差旅费报销流程',
      libraryHint: /差旅|出差|费用报销/u,
      verify: body => travelObject.test(body) && (!isLodging || lodging.test(body))
        && (!vendor.test(body) || /差旅|出差/u.test(body))
        && (isLimit ? metric.test(body) : expense.test(body) && process.test(body)) ? 'direct' : undefined,
    };
  }
}

function normalize(text: string) { return text.normalize('NFKC').toLowerCase().replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, '').trim(); }
function compact(text: string) { return normalize(text).replace(/[^\p{L}\p{N}]/gu, ''); }

export function standaloneCalculation(query: string) {
  const original = normalize(query).replace(/\s+/gu, '');
  // 裸日期、版本号和编号可能含横线或斜线。只有明确求值或有明显运算符时才跳过查库。
  if (!/[+×*÷%^]|计算|算一下|求值|等于|是多少|=/u.test(original)) return false;
  const expression = original
    .replace(/^(?:请问|请)?(?:计算(?:一下)?|算一下|求值)?[:：]?/u, '')
    .replace(/(?:等于(?:多少|几)|是多少|等于|=)?[?。!]?$/u, '');
  return /^[-−+]?(?:\d|\()[\d.+\-−×*÷/%^()]*[+\-−×*÷/%^][\d.()]+$/u.test(expression);
}

function contains(text: string, term: string) {
  if (/\p{Script=Han}/u.test(term)) return text.includes(term);
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'u').test(text);
}

function queryParts(query: string) {
  const parts: string[] = [];
  let part = '';
  for (const word of words.segment(query)) {
    if (connectors.has(word.segment) || /^[、；;]$/u.test(word.segment)) {
      if (part.trim()) parts.push(part);
      part = '';
    } else part += word.segment;
  }
  if (part.trim()) parts.push(part);
  return parts;
}

function keywords(text: string, omit: ReadonlySet<string>) {
  const keys = new Set<string>();
  let singles = '';
  function add(term: string) {
    if (term.length >= 2 && !filler.has(term) && !omit.has(term) && !/^\d+$/u.test(term)) keys.add(term);
  }
  for (const token of words.segment(text)) {
    if (token.isWordLike && /^\p{Script=Han}$/u.test(token.segment) && !/^[的了是都在中里对从为把等有吗呢几啥]$/u.test(token.segment)) {
      singles += token.segment;
      continue;
    }
    add(singles);
    singles = '';
    if (token.isWordLike) add(token.segment);
  }
  add(singles);
  const specific = [...keys].filter(key => !lowSpecificity.has(key));
  // 例如「乌拉圭概况」仍可用「概况」定位，避免全部词被移除。
  return specific.length ? specific : [...keys];
}

export interface EvidenceText {
  text: string;
  documentName: string;
  documentVersion?: string;
  effectiveDate?: string;
}

export function evidenceScore(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : -1;
}

function standardRefs(text: string) {
  return [...text.matchAll(/\b((?:iec|ieee|iso|gb(?:\s*\/\s*t)?|dl\s*\/\s*t|nb\s*\/\s*t)\s*\d+(?:[.-]\d+)*)(?::(\d{4}))?/gu)]
    .map(match => ({ id: match[1].replace(/\s+/gu, ''), year: match[2] }));
}

type Standard = ReturnType<typeof standardRefs>[number];
type Topic = { terms: string[]; region?: string[]; standard?: Standard; year?: string; intent?: BusinessIntent; label: string };
export type EvidenceDecision = { topics: number[]; directTopics: number[]; quality: number; reason: 'empty-text' | 'no-topic' | 'related' | 'direct' | 'semantic-direct' | 'semantic-unrelated' };

const compareQuery = /比较|对比|区别|差异|\b(?:compare|versus|differences?)\b/u;
const comparisonWords = /比较|对比|区别|差异/gu;
const broadQuery = /哪些|有什么|全部|所有|汇总|一览|梳理|列出|清单|分别|概览|\b(?:all requirements|overview|what are the (?:requirements|steps))\b/u;
const requestedList = /(?:需要|应提交|要提交|应提供|要准备)?(?:哪些|什么)(?:材料|资料|文件|手续|步骤|条款|要求|规定|条件|事项)(?=[?？!！。 ]*$)/u;
export const requirementText = /应(?:当|该|用|配置|设置|符合|满足|进行|采取|使用|采用|保持|提交|达到|通过|提供|为|按|具备)|须|需(?:要|提供|满足)|不得|禁止|严禁|必须|要求|规定|提交|审核|审批|验收|采用|[≤≥]|\b(?:shall|must|required)\b/iu;

function namedRegions(text: string) {
  const wordSet = new Set([...words.segment(text)].map(part => part.segment));
  const countries = [...regions.values()].filter(names => names.some(name =>
    /\p{Script=Han}/u.test(name) ? wordSet.has(name) || (name.length >= 3 && text.includes(name)) : contains(text, name),
  ));
  return countries.concat(provinces.filter(([name]) => wordSet.has(name) || text.includes('国网' + name)
    || ['省', '市', '自治区', '壮族自治区', '回族自治区', '维吾尔自治区', '特别行政区'].some(suffix => text.includes(name + suffix))));
}

function regionEvidence(title: string, body: string, names: string[], terms: string[]) {
  const peers = (text: string) => namedRegions(text).filter(region => provincialNames.has(region) === provincialNames.has(names));
  if (provincialNames.has(names)) {
    const scopes = [...body.matchAll(/(?:^|\n|#{1,6}\s*)(?:用于|适用范围|适用地区|适用区域|适用对象)\s*[:：]?\s*([^\n#。]+)/gu)];
    const explicit = scopes.flatMap(match => peers(match[1]));
    if (explicit.length) return explicit.includes(names);
    const titled = peers(title);
    if (titled.length === 1 && names.some(name => new RegExp(`(?:国网|国家电网)${name}|${name}(?:省|市|地区|区域|项目|产品)`, 'u').test(title))) return true;
    return body.split(/[。；;\n]/u).some(line => peers(line).includes(names) && names.some(name =>
      new RegExp(`${name}(?:省|市|地区|区域|项目|电网)(?:的)?(?:项目|产品|要求|标准|须|应|适用)|(?:国网|国家电网)${name}(?:省|市)?(?:要求|规定|项目)`, 'u').test(line)));
  }
  const titled = peers(title);
  const heading = body.split(/[:：。！\n]/u, 1)[0];
  const lead = titled.length ? titled : peers(heading);
  if (lead.length === 1) return lead[0] === names;
  if (lead.length > 1) {
    return body.split(/[。！；;\n]/u).some(line => {
      const subjects = peers(line);
      return subjects.length === 1 && subjects[0] === names && (!terms.length || terms.some(term => contains(line, term)));
    });
  }
  return peers(body).includes(names);
}

/** 检查正文中的主题词，并用正文或文件名核对显式国家和完整标准编号。 */
export function checkEvidence(query: string, synonyms: readonly EvidenceSynonym[] = []) {
  const original = normalize(query);
  const active = synonyms.map(rule => ({
    term: normalize(rule.term), aliases: rule.aliases.map(normalize).sort((a, b) => b.length - a.length), context: rule.context.map(normalize),
  })).filter(rule => rule.context.some(term => contains(original, term)) && [rule.term, ...rule.aliases].some(term => contains(original, term)));
  const replaceAliases = (text: string) => active.reduce((content, rule) => {
    if (content.includes(rule.term)) return content;
    for (const alias of rule.aliases) {
      if (!contains(content, alias)) continue;
      const escaped = alias.replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&');
      const pattern = /\p{Script=Han}/u.test(alias) ? escaped : '(?<![a-z0-9])' + escaped + '(?![a-z0-9])';
      content = content.replace(new RegExp(pattern, 'gu'), () => rule.term);
    }
    return content;
  }, text);
  const normalized = replaceAliases(original);
  const comparison = compareQuery.test(normalized);
  const exact = compact(normalized);
  const quoted = exact.length >= 55 && !/[？?]|\b(?:how|what|compare|which)\b|多少|怎么|如何|请问|有哪些|是否/u.test(normalized);
  const scopes = quoted ? [] : namedRegions(normalized);
  const regionalOverview = scopes.length > 0 && /(?:省别|国别)(?:要求|规定|条件)|(?:地区|产品)[^。！？\n]{0,40}(?:要求|规定|条件)[^。！？\n]{0,4}(?:是什么|有什么|有哪些)/u.test(normalized);
  const singlePart = !quoted && queryParts(normalized).length <= 1;
  const generalOverview = singlePart && (
    /(?:是什么|是多少|包括什么|包括哪些)/u.test(normalized)
    || /(?:流程|步骤|手续|办理|申请)[^。！？\n]{0,6}(?:怎么办|怎么弄|怎么走|如何办理|如何做|怎么做)/u.test(normalized));
  const exploratory = broadQuery.test(normalized) || comparison || regionalOverview || generalOverview;
  const standards = standardRefs(normalized);
  const editionYear = normalized.match(/(?:版本|版次|生效日期|适用年份)\s*[:：为]?\s*(20\d\d)|\b(20\d\d)(?:年)?版/u);
  const editionYears = comparison ? [...new Set([...normalized.matchAll(/\b(20\d\d)(?=\s*(?:年?版|年\b|和|与|、))/gu)].map(match => match[1]))] : [];
  const year = editionYears.length > 1 ? undefined : editionYear?.[1] ?? editionYear?.[2];
  const requestedDate = normalized.match(/(?:生效(?:日期)?|适用日期)\s*[:：为]?\s*(20\d\d)[年./-](\d{1,2})[月./-](\d{1,2})/u);
  const day = requestedDate?.slice(1).map(value => value.padStart(2, '0')).join('-');
  const pieces = quoted ? [normalized] : queryParts(normalized);
  const clarification = /^(?:请问|请帮我|帮我)?(?:怎么|如何)?报账(?:怎么弄|流程|怎么做|怎么办)?[?。!？]*$/u.test(normalized)
    ? '请先确认是员工费用报销、供应商结算，还是财务入账。' : undefined;
  const omit = new Set(scopes.flatMap(names => names.flatMap(name => [...words.segment(name)].map(part => part.segment))));
  const administrativeSuffix = /^(?:壮族自治区|回族自治区|维吾尔自治区|特别行政区|自治区|省|市)/u;
  const withoutProvince = (piece: string) => scopes.filter(scope => provincialNames.has(scope)).reduce((text, [name]) =>
    text.replaceAll('国网' + name, name).split(name).map((part, index) => index ? part.replace(administrativeSuffix, '') : part).join(' '), piece);
  if (exploratory && scopes.length) for (const term of ['产品', '项目', '公司', '国网', '省', '市', '自治区', '省别', '国别', '是什么']) omit.add(term);
  if (standards.length) for (const term of ['iec', 'ieee', 'iso', 'gb', 'dl', 'nb']) omit.add(term);
  const sharedComparison = comparison && pieces.length > 1 ? pieces.at(-1)?.match(/的([^的]+)$/u)?.[1] : undefined;
  const sharedTerms = sharedComparison ? keywords(sharedComparison.replace(comparisonWords, ''), omit) : [];
  const parts = pieces.map((piece, index) => {
    let subject = withoutProvince(piece).replace(/\b(?:iec|ieee|iso|gb(?:\s*\/\s*t)?|dl\s*\/\s*t|nb\s*\/\s*t)\s*\d+(?:[.-]\d+)*(?::\d{4})?/gu, '');
    if (editionYears.length > 1) subject = subject.replace(/20\d\d\s*(?:年?版|年)?/gu, '');
    if (exploratory) subject = subject.replace(requestedList, '');
    if (comparison) subject = subject.replace(comparisonWords, '');
    const terms = keywords(subject, omit);
    if (terms.length && index < pieces.length - 1) terms.push(...sharedTerms.filter(term => !terms.includes(term)));
    return { terms, regions: quoted ? [] : namedRegions(piece), standards: standardRefs(piece), intent: businessIntent(piece) };
  });
  const topics: Topic[] = [];
  let currentRegions: string[][] = [];
  let currentStandards: Standard[] = [];
  let awaitingTerms = false;
  for (const part of parts) {
    if (part.regions.length) currentRegions = awaitingTerms ? [...new Set([...currentRegions, ...part.regions])] : part.regions;
    if (part.standards.length) currentStandards = awaitingTerms ? [...currentStandards, ...part.standards] : part.standards;
    if (!part.terms.length && !part.intent) { awaitingTerms = true; continue; }
    awaitingTerms = false;
    for (const region of currentRegions.length ? currentRegions : [undefined]) {
      for (const standard of currentStandards.length ? currentStandards : [undefined]) {
        const scope = [scopes.length > 1 ? region?.[0] : undefined, standards.length > 1 ? standard?.id : undefined].filter(Boolean);
        topics.push({ terms: part.terms, region, standard, intent: part.intent, label: [...scope, part.intent?.canonical ?? part.terms.join('／')].filter(Boolean).join(' · ') });
      }
    }
  }
  if (!topics.length && (scopes.length || standards.length)) {
    for (const region of scopes.length ? scopes : [undefined]) {
      for (const standard of standards.length ? standards : [undefined]) {
        topics.push({ terms: [], region, standard, label: region?.[0] ?? standard?.id ?? '' });
      }
    }
  }
  if (editionYears.length > 1) {
    const common = topics.length ? topics.splice(0) : [{ terms: [], label: '' }];
    for (const topic of common) for (const edition of editionYears) {
      topics.push({ ...topic, year: edition, label: [`${edition}版`, topic.label].filter(Boolean).join(' · ') });
    }
  }

  function compatible({ text, documentName, documentVersion, effectiveDate }: EvidenceText) {
    const rawBody = normalize(text);
    const body = active.some(rule => rule.context.some(term => contains(rawBody, term))) ? replaceAliases(rawBody) : rawBody;
    if (!body || clarification) return { body, title: '', indices: [] };
    const title = normalize(documentName);
    const source = title + '\n' + body;
    const hasEdition = (edition: string) => [documentVersion, effectiveDate, title].some(value => value?.includes(edition)) ||
      new RegExp(edition + '(?:年)?(?:版|修订|生效)|(?:生效日期|版本)\\s*[:：]?\\s*' + edition, 'u').test(body);
    if ((day && effectiveDate !== day) || (year && !hasEdition(year))) {
      return { body, title, indices: [] };
    }
    const actualStandards = standards.length ? standardRefs(source) : [];
    const indices = topics.flatMap((topic, index) => {
      if (topic.year && !hasEdition(topic.year)) return [];
      if (topic.region && !regionEvidence(title, provincialNames.has(topic.region) ? text : body, topic.region, topic.terms)) return [];
      const standard = topic.standard;
      if (standard && !actualStandards.some(actual => actual.id === standard.id && (!standard.year || actual.year === standard.year))) return [];
      return [index];
    });
    return { body, title, indices: topics.length ? indices : [0] };
  }

  function evaluate(item: EvidenceText): EvidenceDecision {
    const { body, title, indices } = compatible(item);
    if (!body) return { topics: [], directTopics: [], quality: 0, reason: 'empty-text' };
    const exactMatch = exact.length >= 4 && compact(body).includes(exact);
    const accepted: number[] = [];
    const directTopics: number[] = [];
    for (const index of indices) {
      const topic = topics[index];
      if (!topic) continue;
      if (topic.intent) {
        const match = topic.intent.verify(body, title);
        if (!match) continue;
        if (match === 'direct') directTopics.push(index);
      } else {
        // 提问措辞不应成为技术条款的必备词。地区、版本和标准约束由 compatible 校验。
        const anchors = topic.terms.filter(term => !/^(对于|关于|有关|设计|注意|事项|相关|方面|具体|什么|要求|有哪些)$/u.test(term));
        const terms = anchors.length ? anchors : topic.terms;
        const found = terms.filter(term => contains(body, term));
        const scopedOverview = exploratory && !terms.length && requirementText.test(body);
        const coversSubject = topics.length === 1 || terms.every(term => contains(body, term) || contains(title, term));
        if (exactMatch || (found.length && coversSubject) || scopedOverview || (!terms.length && !exploratory)) directTopics.push(index);
        else if (!exploratory || !terms.some(term => contains(title, term)) || !requirementText.test(body)) continue;
      }
      accepted.push(index);
    }
    if (!topics.length && indices.length && exactMatch) { accepted.push(0); directTopics.push(0); }
    const quality = directTopics.length ? 2 : accepted.length ? 1 : 0;
    return { topics: accepted, directTopics, quality, reason: quality === 2 ? 'direct' : quality === 1 ? 'related' : 'no-topic' };
  }
  const matches = (item: EvidenceText) => evaluate(item).topics;

  function summarizeDecisions(decisions: readonly EvidenceDecision[]) {
    const covered = new Set(decisions.flatMap(result => result.directTopics));
    const any = decisions.some(result => result.topics.length);
    const missingTopics = topics.length > 1 || any ? topics.flatMap((topic, index) => covered.has(index) ? [] : [topic.label]) : [];
    return { status: !any ? 'none' as const : missingTopics.length ? 'partial' as const : 'matched' as const, missingTopics };
  }

  const intents = topics.flatMap(topic => topic.intent ? [topic.intent] : []);
  const alternativeTerms = [...new Set([...intents.map(intent => intent.canonical), ...active.map(rule => rule.term)]
    .filter(term => !original.includes(normalize(term))))];
  const focused = topics.length === 1 ? topics[0].intent?.supplement : undefined;
  return {
    matches, evaluate, summarize: (items: readonly EvidenceText[]) => summarizeDecisions(items.map(evaluate)), summarizeDecisions, clarification, exploratory,
    // Known business anchors also keep a semantic decision from upgrading a different procedure.
    semanticTopics: (item: EvidenceText) => {
      const { body, title, indices } = compatible(item);
      return indices.filter(index => {
        const intent = topics[index]?.intent;
        return !intent || intent.verify(body, title) === 'direct';
      });
    },
    retainsRelated: (decision: EvidenceDecision) => decision.reason === 'related'
      && decision.topics.some(index => topics[index]?.intent?.retainRelated === true),
    confident: (item: EvidenceText) => {
      const body = compact(item.text);
      const direct = evaluate(item).directTopics;
      return direct.length > 0 && direct.every(index => {
        const topic = topics[index];
        return Boolean(topic?.intent || topic?.region || topic?.standard || (exact.length >= 6 && body.includes(exact))
          || (topic?.terms ?? []).some(term => term.length >= 4 && body.includes(compact(term))));
      });
    },
    semanticQueryTopics: topics.length ? topics.map((topic, index) => ({ index, label: topic.label })) : [{ index: 0, label: '原问题' }],
    focusedTerms: (decisions: readonly EvidenceDecision[]) => {
      const covered = new Set(decisions.flatMap(decision => decision.directTopics));
      return topics.flatMap((topic, index) => covered.has(index) ? [] : [[topic.region?.[0], topic.standard?.id,
        (topic.year ?? topic.standard?.year) && `${topic.year ?? topic.standard?.year}版`, topic.intent?.canonical ?? topic.terms.join(' ')].filter(Boolean).join(' ')]);
    },
    diagnosticTopics: topics.map((topic, index) => ({ index, region: topic.region?.[0], standard: topic.standard?.id, year: topic.year ?? topic.standard?.year, intent: topic.intent?.canonical })),
    supplement: focused ? (normalize(focused) === original ? undefined : focused)
      : alternativeTerms.length ? [query, ...alternativeTerms].join(' ') : undefined,
    libraryPriority: (library: { name: string; description?: string }) => (scopes.length > 0 && /国别|省别|区域要求/u.test(library.name))
      || intents.some(intent => intent.libraryHint.test(normalize(library.name + ' ' + (library.description ?? '')))),
  };
}
