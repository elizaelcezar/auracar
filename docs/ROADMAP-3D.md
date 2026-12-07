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

## Bibliotecas / fontes de modelos (pesquisa)
- **Sketchfab** — modelos gratuitos com licença CC (ex.: Peugeot 208 2012–2019 3 portas, 208 2021).
  https://sketchfab.com/3d-models/peugeot-208-3-door-2012-2019-e564b1d9486d4c818b97b301303c08bf
  - Download exige conta; exportar em **glTF/GLB**; modelos podem ter 500k+ vértices (precisa decimar para mobile).
- **CGTrader / TurboSquid / Hum3D / 3DModels.org** — modelos pagos (US$ 20–150), PBR, prontos para jogo.
  Verificar licença de **redistribuição dentro de app**; muitas permitem uso pessoal, não revenda.
- **Não existe** uma API/biblioteca oficial que entregue “o modelo exato de qualquer carro” por VIN.
  O mais próximo é um **registro próprio**: VIN/versão → arquivo GLB + escala + nomes das peças de luz.
- Modelos genéricos por carroceria (hatch/sedan/SUV/picape) como fallback.

## VIN → modelo
- OBD2 entrega o **VIN** (PID 0902), não o modelo. A identificação é por decodificador:
  - NHTSA vPIC (grátis, foco EUA) — cobertura limitada para VIN brasileiro (936...).
  - Decodificadores pagos (Vincario, ClearVIN, CarVertical) ou base FIPE/placa no Brasil.
  - Para o 208, mapear localmente prefixo do VIN + ano → versão (1.5 Allure).
- Guardar o resultado no perfil (`mm_profile`) e usar como chave do modelo 3D.

## Como integrar
1. Manifesto `models.json` no servidor: `{ "vinPrefix": "...", "glb": "...", "scale": 1.0, "nodes": { "headlight": "...", "taillight": "...", "brake": "...", "reverse": "...", "indicatorL": "...", "wiper": "..." }, "license": "CC-BY ..." }`.
2. Baixar sob demanda e cachear (não embutir dezenas de modelos no APK).
3. Renderizar com three.js (GLTFLoader) dentro do WebView; iluminar materiais por nome.
4. Fallback: modelo genérico + foto 2D atual.
5. Créditos de licença na tela “Sobre”.

## Limitação importante
A maioria dos modelos de marketplace é **estática** (sem peças nomeadas). Para acender farol/seta/freio é preciso preparar o modelo (separar materiais/nós) — um trabalho por modelo, não automático.
