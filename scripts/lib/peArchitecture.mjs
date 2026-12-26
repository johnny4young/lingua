import { open } from 'node:fs/promises';

const IMAGE_FILE_MACHINE_AMD64 = 0x8664;
const IMAGE_FILE_MACHINE_ARM64 = 0xaa64;

/**
 * Read the COFF Machine field from a Windows PE executable, DLL, or `.node`
 * addon without spawning external tools.
 *
 * @param {string} filePath
 * @returns {Promise<'x64' | 'arm64'>}
 */
export async function readPeMachine(filePath) {
  const handle = await open(filePath, 'r');
  try {
    const dosHeader = Buffer.alloc(0x40);
    const dosRead = await handle.read(dosHeader, 0, dosHeader.length, 0);
    if (dosRead.bytesRead < 0x40 || dosHeader[0] !== 0x4d || dosHeader[1] !== 0x5a) {
      throw new Error(`Not a valid PE binary (missing MZ header): ${filePath}`);
    }

    const peOffset = dosHeader.readUInt32LE(0x3c);
    if (peOffset < 0x40) {
      throw new Error(
        `Not a valid PE binary (invalid PE header offset 0x${peOffset.toString(16)}): ${filePath}`
      );
    }
    const peHeader = Buffer.alloc(6);
    const peRead = await handle.read(peHeader, 0, peHeader.length, peOffset);
    if (
      peRead.bytesRead < 6 ||
      peHeader[0] !== 0x50 ||
      peHeader[1] !== 0x45 ||
      peHeader[2] !== 0x00 ||
      peHeader[3] !== 0x00
    ) {
      throw new Error(`Not a valid PE binary (missing PE signature): ${filePath}`);
    }

    const machine = peHeader.readUInt16LE(4);
    if (machine === IMAGE_FILE_MACHINE_AMD64) return 'x64';
    if (machine === IMAGE_FILE_MACHINE_ARM64) return 'arm64';
    throw new Error(
      `Unsupported PE machine 0x${machine.toString(16).padStart(4, '0')} in ${filePath}`
    );
  } finally {
    await handle.close();
  }
}
