# Banco de imagens dos veículos (AURACAR)

Objetivo: gerar **uma vez** a imagem de cada veículo no mesmo estilo e reutilizar
para todos os usuários.

## Estilo de referência (auracar-studio-v1)
Use sempre o **Peugeot 208** (`web/cars/peugeot-208.png`) como referência de
posicionamento e estilo:

- vista 3/4 frontal, carro levemente voltado para a esquerda;
- câmera na altura do peito, composição centralizada;
- fundo escuro azul-marinho com vinheta;
- luz de contorno ciano nas bordas da carroceria;
- reflexo suave no piso;
- sem texto, sem logos, sem pessoas.

## Como adicionar um veículo
1. Gere a imagem com o prompt acima (mesmo estilo/framing).
2. Salve em `web/cars/<slug>.png` (e no APK em `android/app/src/main/assets/cars/`).
3. Adicione uma entrada em `web/cars/manifest.json`:

```json
{ "keys": ["208"], "file": "peugeot-208.png", "label": "Peugeot 208" }
```

`keys` são trechos do nome FIPE; a primeira correspondência é usada.

## Como o app usa
- O app baixa `cars/manifest.json` e procura o modelo do veículo confirmado.
- Se encontrar, mostra a foto no card do Veículo (3D fica como fallback).
- O banco é servido pelo próprio site, então todos os usuários compartilham.
