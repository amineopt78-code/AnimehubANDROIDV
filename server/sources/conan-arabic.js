// Conan-Arabic/Subtitles على GitHub. لم نجد ملف ترخيص، لذلك يشترط الاستيراد تأكيد المدير.
import { parseFileName } from '../filename.js';

const REPO = 'Conan-Arabic/Subtitles';
const FOLDERS = ['1.Original', '2.Remastered', '3.Crunchyroll Remastered', '4.Netflix Remastered'];
const fail = (status, message) => Object.assign(new Error(message), { status });

export default {
  id: 'conan-arabic', label: 'Conan-Arabic (GitHub)', mode: 'remote', site: 'https://github.com/' + REPO,
  note: 'مسلسل المحقق كونان فقط (AniList 235). المستودع بلا ملف ترخيص ظاهر: تأكد من حقك في إعادة التوزيع. راجع ترقيم الحلقات في المعاينة.',
  anilistId: 235, folders: FOLDERS,
  /** يعيد ملفات الحلقات المطلوبة (50 على الأكثر)، ملف واحد لكل حلقة. */
  async fetchRange({ folder, from, to }, { fetcher = fetch } = {}) {
    if (!FOLDERS.includes(folder)) throw fail(400, 'مجلد غير معروف');
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from || to - from >= 50) throw fail(400, 'حدد مدى من 50 حلقة على الأكثر');
    const get = async url => {
      const response = await fetcher(url, { headers: { 'User-Agent': 'AnimeHub' }, signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw fail(502, 'GitHub HTTP ' + response.status);
      return response;
    };
    const tree = await (await get(`https://api.github.com/repos/${REPO}/git/trees/main?recursive=1`)).json();
    if (tree.truncated) throw fail(502, 'قائمة GitHub ناقصة، استعمل رفع ZIP');
    const chosen = new Map();
    for (const node of tree.tree || []) {
      if (node.type !== 'blob' || !node.path.startsWith(folder + '/') || !/\.(ass|ssa|srt|vtt)$/i.test(node.path)) continue;
      const { episode, confidence } = parseFileName(node.path.slice(folder.length + 1));
      if (confidence === 'sure' && episode >= from && episode <= to && !chosen.has(episode)) chosen.set(episode, node.path);
    }
    const files = [];
    for (const [, path] of [...chosen].sort((a, b) => a[0] - b[0])) {
      const url = `https://raw.githubusercontent.com/${REPO}/main/` + path.split('/').map(encodeURIComponent).join('/');
      files.push({ name: path.split('/').pop(), bytes: Buffer.from(await (await get(url)).arrayBuffer()) });
    }
    if (!files.length) throw fail(404, 'لا توجد ملفات لهذا المدى');
    return files;
  }
};
