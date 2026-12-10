const scheme = matchMedia('(prefers-color-scheme: dark)');
const update = () => { document.documentElement.dataset.theme = scheme.matches ? 'dark' : 'light'; };
update();
scheme.addEventListener('change', update);

const stages = [
  '正在安全读取本机设置，准备好后会自动打开',
  '正在唤醒本地宿主与个人记忆服务…',
  '正在连接对话工作台，马上就绪…',
];
const hint = document.getElementById('startup-hint');
let stageIndex = 0;
if (hint) {
  setInterval(() => {
    const prep = document.getElementById('preparing');
    if (!prep || prep.hidden) return;
    stageIndex = Math.min(stages.length - 1, stageIndex + 1);
    if (hint.textContent === stages[stageIndex]) return;
    hint.classList.add('is-fading');
    setTimeout(() => {
      hint.textContent = stages[stageIndex];
      hint.classList.remove('is-fading');
    }, 220);
  }, 3400);
}
