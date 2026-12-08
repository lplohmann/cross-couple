# Cross Couple

Palavras cruzadas a dois, em tempo real. Web app (PWA) que roda no navegador do Android e do iPhone e pode ser instalado na tela inicial.

- Tabuleiro 8x12 gerado na hora com 18 a 24 palavras do português (acentos ignorados no tabuleiro).
- Cada jogador tem 6 peças e 60 segundos por vez.
- Sincronização e placar geral no Supabase (projeto "Cross Couple").

Arquivos: `index.html`, `style.css`, `app.js` (tela e sincronização), `logic.js` (regras e pontuação), `gen.js` (gerador do tabuleiro), `words.json` (lista de palavras), `vendor/supabase.js` (supabase-js 2.x, UMD).
