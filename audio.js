import { mascarar } from './sync.js';

const sintese = window.speechSynthesis || null;
const FEM = /francisca|luciana|fernanda|maria|vit[oó]ria|camila|helena/i;
const MASC = /ant[oô]nio|daniel|felipe|ricardo|thiago|marcos|reed/i;
const BR = /^pt[-_]br/i;
const VOZES_NATURAIS = { feminina: 'pf_dora', masculina: 'pm_alex' };
const LIMITE_VINHETA = 2500;
const LIMITE_GERACAO = 20000;
const MARCA_BAIXADA = 'kumi:voz-baixada';

const espera = ms => new Promise(ok => setTimeout(ok, ms));
const vinheta = new Audio('./vinheta.mp3');
vinheta.preload = 'auto';

const fila = [];
const pedidos = new Map();
const cache = new Map();
const ouvintesNatural = [];
let ctx = null;
let liberado = false;
let rodando = false;
let emUso = null;
let destravando = Promise.resolve();
let worker = null;
let carregamento = null;
let fimDaCarga = () => {};
let contador = 0;
let natural = { estado: 'parada', pct: 0, erro: '' };

export const temVoz = () => !!sintese;
export const audioLiberado = () => liberado;
export const audioOcupado = () => rodando || fila.length > 0;

export function vozesPt() {
  if (!sintese) return [];
  const ordem = v => (BR.test(v.lang) ? 0 : 1);
  return sintese.getVoices().filter(v => /^pt/i.test(v.lang)).sort((a, b) => ordem(a) - ordem(b));
}

export function aoMudarVozes(fn) {
  if (!sintese) return;
  if (sintese.addEventListener) sintese.addEventListener('voiceschanged', fn);
  else sintese.onvoiceschanged = fn;
}

if (sintese) {
  sintese.getVoices();
  aoMudarVozes(() => sintese.getVoices());
}

function textoNatural() {
  const { estado, pct, erro } = natural;
  if (estado === 'baixando') return 'Baixando a voz natural pela 1ª vez' + (pct ? ' · ' + pct + '%' : '…') + ' (usando a voz do aparelho)';
  if (estado === 'preparando') return 'Preparando a voz natural…';
  if (estado === 'ativa') return 'Voz natural ativa ✓';
  if (estado === 'falha') return 'Voz natural indisponível, usando a voz do aparelho. Motivo: ' + erro;
  return '';
}

function mudarNatural(novo) {
  natural = Object.assign({}, natural, novo);
  ouvintesNatural.forEach(fn => fn(textoNatural(), natural.estado));
}

export function aoMudarVozNatural(fn) {
  ouvintesNatural.push(fn);
  fn(textoNatural(), natural.estado);
}

function falhaNatural(erro) {
  console.error(erro);
  if (worker) worker.terminate();
  worker = null;
  pedidos.forEach(p => p.ok(null));
  pedidos.clear();
  cache.clear();
  mudarNatural({ estado: 'falha', erro: String(erro).slice(0, 140) });
  fimDaCarga();
}

function receberDoWorker({ data }) {
  if (data.tipo === 'progresso' && natural.estado === 'baixando') mudarNatural({ pct: data.pct });
  if (data.tipo === 'falha') falhaNatural(data.erro);
  if (data.tipo === 'pronto') {
    try { localStorage.setItem(MARCA_BAIXADA, '1'); } catch (e) { console.warn(e); }
    mudarNatural({ estado: 'ativa' });
    fimDaCarga();
  }
  if (data.tipo === 'audio') {
    const pedido = pedidos.get(data.id);
    if (!pedido) return;
    pedidos.delete(data.id);
    if (data.erro) {
      console.error(data.erro);
      cache.delete(pedido.chave);
      pedido.ok(null);
    } else {
      pedido.ok(data);
    }
  }
}

function carregarVozNatural() {
  if (worker) return;
  if (!window.Worker || !window.WebAssembly || !ctx) {
    falhaNatural('navegador sem suporte');
    return;
  }
  let baixada = false;
  try { baixada = localStorage.getItem(MARCA_BAIXADA) === '1'; } catch (e) { console.warn(e); }
  carregamento = new Promise(ok => { fimDaCarga = ok; });
  mudarNatural({ estado: baixada ? 'preparando' : 'baixando', pct: 0, erro: '' });
  try {
    worker = new Worker(new URL('./voz-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = receberDoWorker;
    worker.onerror = () => falhaNatural('não foi possível iniciar o voz-worker.js');
    worker.postMessage({ tipo: 'carregar' });
  } catch (e) {
    falhaNatural(e.message);
  }
}

function gerar(texto, config) {
  if (natural.estado !== 'ativa') return null;
  const voz = VOZES_NATURAIS[config.voz] || VOZES_NATURAIS.feminina;
  const velocidade = Number(config.velocidade) || 0.9;
  const chave = [voz, velocidade, texto].join('|');
  if (!cache.has(chave)) {
    const id = ++contador;
    cache.set(chave, new Promise(ok => {
      pedidos.set(id, { ok, chave });
      worker.postMessage({ tipo: 'falar', id, texto, voz, velocidade });
    }));
    if (cache.size > 30) cache.delete(cache.keys().next().value);
  }
  return cache.get(chave);
}

async function tocarAmostras({ amostras, taxa }) {
  if (!ctx) return false;
  if (ctx.state !== 'running') await Promise.race([ctx.resume(), espera(500)]);
  if (ctx.state !== 'running') return false;
  const buffer = ctx.createBuffer(1, amostras.length, taxa);
  buffer.getChannelData(0).set(amostras);
  const fonte = ctx.createBufferSource();
  fonte.buffer = buffer;
  fonte.connect(ctx.destination);
  return new Promise(ok => {
    let vigia = 0;
    const fim = () => { clearTimeout(vigia); ok(true); };
    fonte.onended = fim;
    vigia = setTimeout(fim, buffer.duration * 1000 + 1000);
    fonte.start();
  });
}

function destravarVinheta() {
  vinheta.muted = true;
  const voltar = () => {
    if (!vinheta.muted) return;
    vinheta.pause();
    vinheta.currentTime = 0;
    vinheta.muted = false;
  };
  const tentativa = vinheta.play();
  return tentativa ? tentativa.then(voltar, voltar) : Promise.resolve(voltar());
}

async function tocarVinheta(tipo) {
  if (tipo === 'nenhum') return;
  await Promise.race([destravando, espera(1000)]);
  vinheta.muted = false;
  await new Promise(ok => {
    let vigia = 0;
    const fim = () => {
      clearTimeout(vigia);
      vinheta.onended = vinheta.onerror = null;
      vinheta.pause();
      ok();
    };
    vinheta.onended = fim;
    vinheta.onerror = fim;
    vigia = setTimeout(fim, LIMITE_VINHETA);
    try { vinheta.currentTime = 0; } catch (e) { console.warn(e); }
    const tentativa = vinheta.play();
    if (tentativa) tentativa.catch(fim);
  });
}

function escolherVoz(config) {
  const todas = vozesPt();
  const masculino = config.voz === 'masculina';
  const especifica = todas.find(v => v.voiceURI === config.vozURI);
  if (especifica) return { voz: especifica, tom: todas.length > 1 ? 1 : masculino ? 0.78 : 1.06 };
  const brasil = todas.filter(v => BR.test(v.lang));
  const lista = brasil.length ? brasil : todas;
  const feminina = lista.find(v => FEM.test(v.name));
  if (masculino) {
    const nomeada = lista.find(v => MASC.test(v.name));
    if (nomeada) return { voz: nomeada, tom: 1 };
    const outra = lista.find(v => v !== (feminina || lista[0]) && !FEM.test(v.name));
    return { voz: outra || lista[0], tom: 0.78 };
  }
  if (feminina) return { voz: feminina, tom: 1 };
  return { voz: lista.find(v => !MASC.test(v.name)) || lista[0], tom: 1.06 };
}

export function montarTexto(c, config) {
  if (c.texto) return c.texto;
  const nome = (config.mascaraNaFala ? mascarar(c.nome, config.mascara) : c.nome || '').replace(/\.$/, '');
  const base = [c.senha && 'Senha ' + c.senha, nome, c.destino].filter(Boolean).join('... ') + '.';
  return config.repetirDestino && c.destino ? base + ' Repetindo... ' + c.destino + '.' : base;
}

function vozDoNavegador(texto, config) {
  return new Promise(ok => {
    if (!sintese) return ok(false);
    const fala = new SpeechSynthesisUtterance(texto);
    const { voz, tom } = escolherVoz(config);
    if (voz) fala.voice = voz;
    fala.lang = voz ? voz.lang.replace('_', '-') : 'pt-BR';
    fala.rate = Number(config.velocidade) || 0.9;
    fala.pitch = tom;
    let comecou = false;
    let acabou = false;
    let vigia = 0;
    const fim = () => {
      if (acabou) return;
      acabou = true;
      clearTimeout(vigia);
      ok(comecou);
    };
    fala.onstart = () => { comecou = true; };
    fala.onend = () => { comecou = true; fim(); };
    fala.onerror = fim;
    vigia = setTimeout(() => { sintese.cancel(); fim(); }, 4000 + texto.length * 150 / fala.rate);
    if (sintese.speaking || sintese.pending) sintese.cancel();
    sintese.resume();
    emUso = fala;
    sintese.speak(emUso);
  });
}

const ficarVisivel = () => new Promise(ok => {
  const conferir = () => {
    if (document.hidden) return;
    document.removeEventListener('visibilitychange', conferir);
    ok();
  };
  document.addEventListener('visibilitychange', conferir);
  conferir();
});

async function falarNatural(texto, config, valido) {
  const geracao = gerar(texto, config);
  if (!geracao) return false;
  const audio = await Promise.race([geracao, espera(LIMITE_GERACAO).then(() => null)]);
  if (!valido()) return true;
  return !!audio && tocarAmostras(audio);
}

async function falar(texto, config, valido) {
  if (await falarNatural(texto, config, valido) || !valido()) return;
  if (await vozDoNavegador(texto, config)) return;
  if (natural.estado === 'baixando' || natural.estado === 'preparando') {
    await Promise.race([carregamento, espera(120000)]);
    if (!valido() || await falarNatural(texto, config, valido)) return;
  }
  if (document.hidden) {
    await ficarVisivel();
    if (valido()) await vozDoNavegador(texto, config);
  }
}

async function processar() {
  if (rodando || !liberado) return;
  rodando = true;
  while (fila.length) {
    const { chamado, config, valido, ok } = fila.shift();
    try {
      if (valido()) {
        const texto = montarTexto(chamado, config);
        gerar(texto, config);
        await tocarVinheta(config.preaviso);
        await espera(180);
        await falar(texto, config, valido);
        await espera(800);
      }
    } catch (e) {
      console.error(e);
    }
    ok();
  }
  rodando = false;
}

export function falarChamado(chamado, config, valido = () => true) {
  return new Promise(ok => {
    fila.push({ chamado, config, valido, ok });
    gerar(montarTexto(chamado, config), config);
    processar();
  });
}

export function desbloquearAudio() {
  const Contexto = window.AudioContext || window.webkitAudioContext;
  if (Contexto && !ctx) ctx = new Contexto();
  if (ctx) ctx.resume();
  if (!liberado) {
    destravando = destravarVinheta();
    if (sintese) {
      const mudo = new SpeechSynthesisUtterance(' ');
      mudo.volume = 0;
      sintese.speak(mudo);
    }
  }
  liberado = true;
  carregarVozNatural();
  processar();
}

export function testarSaida(config) {
  desbloquearAudio();
  return falarChamado({ texto: 'Teste de som do Kumisora... Se você ouviu na caixa, a saída está correta.' }, config);
}

export function testarVoz(config) {
  desbloquearAudio();
  return falarChamado({ senha: '42', nome: 'Gabriel', destino: 'Consultório 3' }, config);
}
