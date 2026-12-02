import { crc32, inflateRawSync } from 'node:zlib';

/**
 * Leitor mínimo de ZIP para testes (aperture-a070i): lê o diretório central,
 * extrai cada entrada (stored ou deflate) e confere o CRC-32. Independente do
 * escritor de produção — se o arquivo estiver malformado, falha aqui.
 */
export function lerZip(zip: Buffer): Map<string, Buffer> {
  const fimDir = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (fimDir < 0) throw new Error('zip sem End of Central Directory');
  const total = zip.readUInt16LE(fimDir + 10);
  let p = zip.readUInt32LE(fimDir + 16);
  const arquivos = new Map<string, Buffer>();
  for (let i = 0; i < total; i += 1) {
    if (zip.readUInt32LE(p) !== 0x02014b50)
      throw new Error('entrada do diretório central inválida');
    const metodo = zip.readUInt16LE(p + 10);
    const crc = zip.readUInt32LE(p + 16);
    const tamanhoComprimido = zip.readUInt32LE(p + 20);
    const nomeLen = zip.readUInt16LE(p + 28);
    const extraLen = zip.readUInt16LE(p + 30);
    const comentarioLen = zip.readUInt16LE(p + 32);
    const local = zip.readUInt32LE(p + 42);
    const nome = zip.subarray(p + 46, p + 46 + nomeLen).toString('utf8');
    if (zip.readUInt32LE(local) !== 0x04034b50)
      throw new Error(`cabeçalho local inválido: ${nome}`);
    const inicio = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const bruto = zip.subarray(inicio, inicio + tamanhoComprimido);
    const dados = metodo === 0 ? Buffer.from(bruto) : metodo === 8 ? inflateRawSync(bruto) : null;
    if (dados === null) throw new Error(`método ${metodo} não suportado: ${nome}`);
    if (crc32(dados) !== crc) throw new Error(`CRC não confere: ${nome}`);
    arquivos.set(nome, dados);
    p += 46 + nomeLen + extraLen + comentarioLen;
  }
  return arquivos;
}
