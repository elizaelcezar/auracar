# Roadmap — carro 3D e diagnóstico de luzes

## O que o OBD2 padrão entrega
O ELM327 em modo 01 entrega motor/emissões (RPM, temperatura, carga, combustível, etc.).
**Não** entrega setas, faróis, luz de freio, ré, alerta, limpador nem lâmpada queimada.
Esses estados ficam na BSI (CAN proprietária PSA), fora do OBD2 genérico.

## Fase 1 — visualizador 3D (precisa de modelo)
- Obter/criar um modelo `.glb` do Peugeot 208 (frente/traseira, rodas, vidros).
- Renderizar com three.js no WebView (ou SceneView no nativo), com rotação por arrasto
  e câmera traseira.
- Iluminação emissiva por estado: farol baixo/alto, lanternas, freio, ré, setas,
  alerta, limpador (animação no para-brisa), e brilho no chão.
- Estados vindos de um objeto `CARSTATE`; até existir CAN, um modo "simulado"
  com toggles na tela do Veículo.

## Fase 2 — ler a BSI (CAN)
- Sniffer CAN 11-bit/500 kbps na porta OBD (pinos 6/14) para os frames da BSI,
  mapeando luzes/setas/limpador.
- Testar requisições PSA (modo 22 / DID) no 208 2014; o ELM327 pode não repassar
  frames proprietários — validar antes de prometer.
- Alternativa: módulo CAN dedicado (ex.: MCP2515/ESP32) publicando via BLE/Wi-Fi.

## Fase 3 — lâmpada queimada
- A BSI normalmente detecta lâmpada aberta e reporta no CAN (ver Fase 2).
- Sem esse dado, opções: sensor de corrente por canal, ou visão computacional
  (câmera traseira) — ambas fora do escopo do OBD2.

## Segurança
- Não operar a tela em movimento; avisos críticos têm prioridade.
- Alterações na CAN podem afetar o carro: testar com o veículo parado.
