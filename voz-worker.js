const MODELO = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const KOKORO = 'https://esm.sh/kokoro-js@1';
const ESPEAK = 'https://cdn.jsdelivr.net/npm/espeak-ng@1.0.2/dist/';
const PONTUACAO = /(\.{3}|[…,.;:!?])/;
const MAPA = [['a^ɪ', 'I'], ['a^ʊ', 'W'], ['d^z', 'ʣ'], ['d^ʒ', 'ʤ'], ['e^ɪ', 'A'], ['o^ʊ', 'O'], ['ə^ʊ', 'Q'], ['s^s', 'S'], ['t^s', 'ʦ'], ['t^ʃ', 'ʧ'], ['ɔ^ɪ', 'Y']];

const fonemasProntos = new Map();
let tts = null;
let criarEspeak = null;
let wasmEspeak = null;
let corrente = Promise.resolve();

async function fonemizar(trecho) {
  if (!fonemasProntos.has(trecho)) {
    const modulo = await criarEspeak({
      arguments: ['--phonout', 'saida', '-q', '-b=1', '--ipa', '--tie=^', '-v', 'pt-br', trecho],
      instantiateWasm: (imports, pronto) => {
        WebAssembly.instantiate(wasmEspeak, imports).then(instancia => pronto(instancia));
        return {};
      }
    });
    let ps = modulo.FS.readFile('saida', { encoding: 'utf8' }).replace(/\s+/g, ' ').trim();
    ps = ps.replace(/\([a-z-]+\)/g, '');
    MAPA.forEach(([de, para]) => { ps = ps.split(de).join(para); });
    fonemasProntos.set(trecho, ps.replace(/[\^-]/g, ''));
    if (fonemasProntos.size > 200) fonemasProntos.delete(fonemasProntos.keys().next().value);
  }
  return fonemasProntos.get(trecho);
}

async function paraFonemas(texto) {
  let saida = '';
  for (const parte of texto.split(PONTUACAO)) {
    if (PONTUACAO.test(parte)) {
      saida = saida.trimEnd() + parte + ' ';
    } else {
      const trecho = parte.replace(/^[\s-]+/, '').trim();
      if (trecho) saida += await fonemizar(trecho);
    }
  }
  return saida.trim();
}

async function sintetizar(texto, voz, velocidade) {
  const fonemas = await paraFonemas(texto);
  if (!fonemas) throw new Error('espeak-ng não gerou fonemas');
  const { input_ids } = tts.tokenizer(fonemas, { truncation: true });
  return tts.generate_from_ids(input_ids, { voice: voz, speed: velocidade });
}

async function carregar() {
  const [{ KokoroTTS }, espeak, resposta] = await Promise.all([
    import(KOKORO),
    import(ESPEAK + 'espeak-ng.js'),
    fetch(ESPEAK + 'espeak-ng.wasm')
  ]);
  if (!resposta.ok) throw new Error('espeak-ng HTTP ' + resposta.status);
  criarEspeak = espeak.default;
  wasmEspeak = await WebAssembly.compile(await resposta.arrayBuffer());
  tts = await KokoroTTS.from_pretrained(MODELO, {
    dtype: 'q8',
    device: 'wasm',
    progress_callback: p => {
      if (p.status === 'progress' && p.file.endsWith('.onnx')) {
        postMessage({ tipo: 'progresso', pct: Math.round(p.progress) });
      }
    }
  });
  await sintetizar('Pronto.', 'pf_dora', 1);
}

async function atender(pedido) {
  if (pedido.tipo === 'carregar') {
    try {
      await carregar();
      postMessage({ tipo: 'pronto' });
    } catch (e) {
      postMessage({ tipo: 'falha', erro: String(e && e.message || e) });
    }
    return;
  }
  try {
    const audio = await sintetizar(pedido.texto, pedido.voz, pedido.velocidade);
    postMessage({ tipo: 'audio', id: pedido.id, amostras: audio.audio.slice(), taxa: audio.sampling_rate });
  } catch (e) {
    postMessage({ tipo: 'audio', id: pedido.id, erro: String(e && e.message || e) });
  }
}

onmessage = ({ data }) => {
  corrente = corrente.then(() => atender(data));
};
