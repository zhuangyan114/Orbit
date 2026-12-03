import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { log } from '../utils/logger';
import type { SymbolCatalog } from '../symbols/symbol-catalog';

function findArmTool(toolName: string): string {
  const pathDirs = (process.env.Path || process.env.PATH || '').split(';');
  for (const dir of pathDirs) {
    const p = path.join(dir, toolName);
    if (fs.existsSync(p)) return p;
  }

  const baseDirs = [
    'C:\\CLionToolchains',
    'C:\\Program Files (x86)\\GNU Arm Embedded Toolchain',
    'C:\\Program Files\\GNU Arm Embedded Toolchain',
    'C:\\SysGCC\\arm-eabi',
    'C:\\Program Files (x86)\\GNU Tools ARM Embedded',
  ];
  for (const base of baseDirs) {
    if (!fs.existsSync(base)) continue;
    try {
      const dirs = fs.readdirSync(base);
      for (const dir of dirs) {
        const binDir = path.join(base, dir, 'bin');
        const p = path.join(binDir, toolName);
        if (fs.existsSync(p)) return p;
      }
    } catch { }
  }

  return toolName;
}

export const NM_EXE = findArmTool('arm-none-eabi-nm.exe');
export const OBJDUMP_EXE = findArmTool('arm-none-eabi-objdump.exe');
export const ADDR2LINE_EXE = findArmTool('arm-none-eabi-addr2line.exe');

export interface SymbolInfo {
  name: string;
  address: number;
  size: number;
  type: string;
}

export function readElfSymbols(elfPath: string): Promise<SymbolInfo[]> {
  return new Promise((resolve) => {
    execFile(NM_EXE, [
      '--defined-only', '-S', '-C', '-p', elfPath,
    ], {
      maxBuffer: 50 * 1024 * 1024,
      timeout: 30000,
      windowsHide: true,
    }, (error, stdout) => {
      if (error) {
        log.eval('readElfSymbols error: ' + error);
        resolve([]);
        return;
      }
      const symbols: SymbolInfo[] = [];
      for (const line of stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parts = trimmed.split(/\s+/);
        if (parts.length < 3) continue;
        const address = parseInt(parts[0], 16);
        if (isNaN(address)) continue;
        let name: string;
        let size = 0;
        let type: string;
        if (parts.length >= 4 && /^[0-9a-fA-F]+$/.test(parts[1]) && /^[A-Za-z]$/.test(parts[2])) {
          type = parts[2];
          size = parseInt(parts[1], 16);
          name = parts.slice(3).join(' ');
        } else {
          type = parts[1] || '?';
          name = parts.slice(2).join(' ');
        }
        symbols.push({ name, address, size, type });
      }
      resolve(symbols);
    });
  });
}

export function findSymbol(symbols: SymbolInfo[], name: string): SymbolInfo | undefined {
  return symbols.find(s => s.name === name);
}

export function findSymbolsByPrefix(symbols: SymbolInfo[], prefix: string): SymbolInfo[] {
  return symbols.filter(s => s.name.startsWith(prefix));
}



export interface DwarfField {
  name: string;
  typeOffset: string;
  byteOffset: number;
  bitSize?: number;
}

export interface DwarfEnumerator {
  name: string;
  value: string;
}

export interface DwarfTypeInfo {
  name: string;
  byteSize: number;
  kind: 'struct' | 'union' | 'typedef' | 'base' | 'pointer' | 'array' | 'enum' | 'subroutine' | 'const' | 'volatile' | 'restrict' | 'unspecified';
  fields?: DwarfField[];
  enumerators?: DwarfEnumerator[];
  typeOffset?: string;
  arrayCount?: number;
  encoding?: string;
}

export interface DwarfInfo {
  varToType: Map<string, string>;
  typeDefs: Map<string, DwarfTypeInfo>;
  globals?: DwarfGlobalVariable[];
  localVariables?: DwarfLocalVariable[];
  cfaRows?: DwarfCfaRow[];
  _diag?: string;
}

export interface DwarfGlobalVariable {
  name: string;
  typeOffset: string;
  address: number;
  file: string;
}

function collectGlobalVariables(dies: any[]): DwarfGlobalVariable[] {
  const globals: DwarfGlobalVariable[] = [];
  const byOffset = new Map<string, any>();
  const index = (die: any) => { byOffset.set(die.offset, die); for (const child of die.children || []) index(child); };
  for (const die of dies) index(die);
  const attributes = (die: any, seen = new Set<string>()): Record<string, string> => {
    if (!die || seen.has(die.offset)) return {};
    seen.add(die.offset);
    const inherited = byOffset.get(die.attrs.DW_AT_specification || die.attrs.DW_AT_abstract_origin);
    return { ...attributes(inherited, seen), ...die.attrs };
  };
  const visit = (die: any, file: string) => {
    if (die.tag === 'DW_TAG_compile_unit') {
      const name = die.attrs.DW_AT_name || '';
      file = path.win32.isAbsolute(name) ? name : path.win32.join(die.attrs.DW_AT_comp_dir || '', name);
    }
    const attrs = die.tag === 'DW_TAG_variable' ? attributes(die) : die.attrs;
    const address = String(attrs.DW_AT_location || '').match(/DW_OP_addr:\s*(?:0x)?([\da-fA-F]+)/);
    if (die.tag === 'DW_TAG_variable' && address && attrs.DW_AT_name && attrs.DW_AT_type) {
      globals.push({ name: attrs.DW_AT_name, typeOffset: attrs.DW_AT_type,
        address: parseInt(address[1], 16), file });
    }
    for (const child of die.children || []) visit(child, file);
  };
  for (const die of dies) visit(die, '');
  return globals;
}

export function buildSymbolCatalog(symbols: SymbolInfo[], dwarf: DwarfInfo): SymbolCatalog {
  const counts = new Map<string, number>();
  const variables = symbols.filter(symbol => /^[bBdDrRsSgGvV]$/.test(symbol.type));
  for (const symbol of variables) counts.set(symbol.name, (counts.get(symbol.name) || 0) + 1);
  const metadata = new Map((dwarf.globals || []).map(variable => [`${variable.name}:${variable.address}`, variable]));
  return {
    roots: variables.map((symbol, index) => {
      const info = metadata.get(`${symbol.name}:${symbol.address}`);
      return { id: `symbol-${index}`, expression: symbol.name, address: symbol.address, size: symbol.size,
        file: info?.file || '其他符号', typeOffset: info?.typeOffset || dwarf.varToType.get(symbol.name) || '', pointerDepth: 0,
        ...((counts.get(symbol.name) || 0) > 1 ? { unavailable: '同名静态变量暂不支持按文件区分，请使用唯一变量名' } : {}),
      };
    }).sort((a, b) => a.file.localeCompare(b.file) || a.expression.localeCompare(b.expression, undefined, { numeric: true })),
    types: Object.fromEntries(dwarf.typeDefs),
  };
}

export interface DwarfLocalVariable {
  name: string;
  typeOffset: string;
  lowPc: number;
  highPc: number;
  fbregOffset: number;
}

export interface DwarfCfaRow {
  lowPc: number;
  highPc: number;
  registerIndex: number;
  offset: number;
}

function parseDwarfOutput(stdout: string): { dies: any[]; errors: string[] } {
  const dies: any[] = [];
  const errors: string[] = [];
  const stack: any[] = [];

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trimEnd();
    const depthMatch = line.match(/^\s*<(\d+)><([0-9a-fA-F]+)>:\s+Abbrev Number:\s+\d+\s+\((.+)\)/);
    if (depthMatch) {
      const depth = parseInt(depthMatch[1]);
      const offset = depthMatch[2];
      const tag = depthMatch[3];
      const die: any = { offset: `0x${offset.toLowerCase()}`, tag, depth, attrs: {}, children: [] };
      while (stack.length > 0 && stack[stack.length - 1].depth >= depth) stack.pop();
      if (stack.length > 0) stack[stack.length - 1].children.push(die);
      else dies.push(die);
      stack.push(die);
      continue;
    }

    if (stack.length === 0) continue;

    const current = stack[stack.length - 1];
    const attrMatch = line.match(/^\s+<[0-9a-fA-F]+>\s+(DW_AT_\w+)\s*:\s*(.+)/);
    if (attrMatch) {
      const attrName = attrMatch[1];
      let attrValue = attrMatch[2].trim();
      const indirectMatch = attrValue.match(/^\(indirect string, offset: (?:0x)?[0-9a-fA-F]+\):\s*(.+)$/);
      if (indirectMatch) {
        attrValue = indirectMatch[1];
      } else if (attrValue.startsWith('<') && attrValue.includes('>')) {
        const refMatch = attrValue.match(/<0x([0-9a-fA-F]+)>/);
        if (refMatch) attrValue = `0x${refMatch[1].toLowerCase()}`;
      } else {
        const quoteMatch = attrValue.match(/^"(.+)"\s*(?:\(.+\))?$/);
        if (quoteMatch) attrValue = quoteMatch[1];
      }
      current.attrs[attrName] = attrValue;
    }
  }
  return { dies, errors };
}

function parseDwarfAddress(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = value.match(/0x([0-9a-fA-F]+)/);
  if (!match) return null;
  const parsed = parseInt(match[1], 16);
  return Number.isFinite(parsed) ? parsed : null;
}

function dwarfRange(die: any, inherited?: { lowPc: number; highPc: number }): { lowPc: number; highPc: number } | null {
  const lowPc = parseDwarfAddress(die.attrs.DW_AT_low_pc);
  const highPcValue = parseDwarfAddress(die.attrs.DW_AT_high_pc);
  if (lowPc === null) return inherited || null;
  if (highPcValue === null) return inherited || null;
  return {
    lowPc,
    highPc: highPcValue > lowPc ? highPcValue : lowPc + highPcValue,
  };
}

export function parseDwarfLocalMetadata(
  infoOutput: string,
  framesOutput: string,
): Pick<DwarfInfo, 'localVariables' | 'cfaRows'> {
  const { dies } = parseDwarfOutput(infoOutput);
  const localVariables: DwarfLocalVariable[] = [];

  const visit = (
    die: any,
    scope: { lowPc: number; highPc: number; usesCfa: boolean } | null,
  ) => {
    let nextScope = scope;
    if (die.tag === 'DW_TAG_subprogram') {
      const range = dwarfRange(die);
      nextScope = range ? {
        ...range,
        usesCfa: /DW_OP_call_frame_cfa/.test(die.attrs.DW_AT_frame_base || ''),
      } : null;
    } else if (die.tag === 'DW_TAG_lexical_block' && scope) {
      const range = dwarfRange(die, scope);
      nextScope = range ? { ...range, usesCfa: scope.usesCfa } : scope;
    }

    if ((die.tag === 'DW_TAG_variable' || die.tag === 'DW_TAG_formal_parameter')
      && nextScope?.usesCfa && die.attrs.DW_AT_name && die.attrs.DW_AT_type) {
      const location = String(die.attrs.DW_AT_location || '');
      const fbreg = location.match(/DW_OP_fbreg:\s*(-?\d+)/);
      if (fbreg) {
        localVariables.push({
          name: die.attrs.DW_AT_name,
          typeOffset: die.attrs.DW_AT_type,
          lowPc: nextScope.lowPc,
          highPc: nextScope.highPc,
          fbregOffset: parseInt(fbreg[1], 10),
        });
      }
    }

    for (const child of die.children || []) visit(child, nextScope);
  };
  for (const die of dies) visit(die, null);

  const cfaRows: DwarfCfaRow[] = [];
  let fdeEnd: number | null = null;
  let pendingRows: Array<{ lowPc: number; registerIndex: number; offset: number }> = [];
  const flushRows = () => {
    if (fdeEnd === null) return;
    for (let index = 0; index < pendingRows.length; index++) {
      const row = pendingRows[index];
      const highPc = pendingRows[index + 1]?.lowPc ?? fdeEnd;
      if (highPc > row.lowPc) cfaRows.push({ ...row, highPc });
    }
    pendingRows = [];
    fdeEnd = null;
  };

  for (const line of framesOutput.split(/\r?\n/)) {
    const fde = line.match(/\bFDE\b.*\bpc=([0-9a-fA-F]+)\.\.([0-9a-fA-F]+)/);
    if (fde) {
      flushRows();
      fdeEnd = parseInt(fde[2], 16);
      continue;
    }
    if (/\bCIE\b/.test(line)) {
      flushRows();
      continue;
    }
    if (fdeEnd === null) continue;
    const row = line.match(/^\s*([0-9a-fA-F]+)\s+r(\d+)([+-]\d+)\b/);
    if (!row) continue;
    pendingRows.push({
      lowPc: parseInt(row[1], 16),
      registerIndex: parseInt(row[2], 10),
      offset: parseInt(row[3], 10),
    });
  }
  flushRows();

  const uniqueRows = new Map<string, DwarfCfaRow>();
  for (const row of cfaRows) {
    uniqueRows.set(`${row.lowPc}:${row.highPc}:${row.registerIndex}:${row.offset}`, row);
  }
  return { localVariables, cfaRows: [...uniqueRows.values()] };
}

function resolveType(offset: string, typeDefs: Map<string, DwarfTypeInfo>, visited: Set<string> = new Set()): DwarfTypeInfo | null {
  if (visited.has(offset)) return null;
  visited.add(offset);
  const info = typeDefs.get(offset);
  if (!info) return null;
  if ((info.kind === 'typedef' || info.kind === 'const' || info.kind === 'volatile' || info.kind === 'restrict') && info.typeOffset) {
    return resolveType(info.typeOffset, typeDefs, visited) || info;
  }
  if (info.kind === 'pointer') return info;
  return info;
}

export async function parseDwarfTypeInfo(elfPath: string): Promise<DwarfInfo> {
  const varToType = new Map<string, string>();
  const typeDefs = new Map<string, DwarfTypeInfo>();
  const dwarfErrors: string[] = [];
  const diagParts: string[] = [];

  try {
    const stdout = await new Promise<string>((resolve) => {
      execFile(OBJDUMP_EXE, [
        '--dwarf=info', elfPath,
      ], {
        maxBuffer: 50 * 1024 * 1024,
        timeout: 30000,
        windowsHide: true,
      }, (error, stdout) => {
        if (error) { log.eval('readDwarfTypes error: ' + error); resolve(''); }
        else { resolve(stdout); }
      });
    });

    if (!stdout) {
      diagParts.push('stdout empty');
      return { varToType, typeDefs, _diag: diagParts.join(' | ') };
    }
    
    diagParts.push(`len=${stdout.length}, dwTagCount=${(stdout.match(/\(DW_TAG_\w+\)/g) || []).length}`);

    const { dies } = parseDwarfOutput(stdout);
    const globals = collectGlobalVariables(dies);
    diagParts.push(`dies=${dies.length}`);
    if (dies.length > 0) {
      const topLevel = dies.filter((d: any) => d.depth === 0 || d.depth === 1);
      diagParts.push(`topDies=${topLevel.length}`);
    }
    function visitDie(die: any, collect: (d: any) => void) {
      collect(die);
      for (const child of (die.children || [])) visitDie(child, collect);
    }

    const allDies: any[] = [];
    for (const d of dies) visitDie(d, d2 => allDies.push(d2));

    let nStruct = 0, nUnion = 0, nTypedef = 0, nBase = 0, nVar = 0;
    for (const d of allDies) {
      if (d.tag === 'DW_TAG_structure_type') nStruct++;
      else if (d.tag === 'DW_TAG_union_type') nUnion++;
      else if (d.tag === 'DW_TAG_typedef') nTypedef++;
      else if (d.tag === 'DW_TAG_base_type') nBase++;
      else if (d.tag === 'DW_TAG_variable') nVar++;
    }
    diagParts.push(`struct=${nStruct}, union=${nUnion}, typedef=${nTypedef}, base=${nBase}, var=${nVar}`);

    for (const die of allDies) {
      if (die.tag === 'DW_TAG_variable' && die.attrs.DW_AT_name && die.attrs.DW_AT_type) {
        varToType.set(die.attrs.DW_AT_name, die.attrs.DW_AT_type);
      }

      if (die.tag === 'DW_TAG_structure_type' || die.tag === 'DW_TAG_union_type') {
        const fields: DwarfField[] = [];
        for (const child of die.children) {
          if (child.tag === 'DW_TAG_member' && child.attrs.DW_AT_name) {
            let offset = 0;
            if (child.attrs.DW_AT_data_member_location) {
              offset = parseInt(child.attrs.DW_AT_data_member_location, 10);
              if (isNaN(offset)) offset = 0;
            }
            fields.push({
              name: child.attrs.DW_AT_name,
              typeOffset: child.attrs.DW_AT_type || '',
              byteOffset: offset,
              ...(child.attrs.DW_AT_bit_size ? { bitSize: parseInt(child.attrs.DW_AT_bit_size, 10) } : {}),
            });
          }
        }
        typeDefs.set(die.offset, {
          name: die.attrs.DW_AT_name || '',
          byteSize: parseInt(die.attrs.DW_AT_byte_size) || 0,
          kind: die.tag === 'DW_TAG_union_type' ? 'union' : 'struct',
          fields,
        });
      }

      if (die.tag === 'DW_TAG_enumeration_type') {
        const enumerators: DwarfEnumerator[] = [];
        for (const child of die.children || []) {
          if (child.tag !== 'DW_TAG_enumerator' || !child.attrs.DW_AT_name || child.attrs.DW_AT_const_value === undefined) continue;
          enumerators.push({
            name: child.attrs.DW_AT_name,
            value: String(child.attrs.DW_AT_const_value),
          });
        }
        typeDefs.set(die.offset, {
          name: die.attrs.DW_AT_name || '',
          byteSize: parseInt(die.attrs.DW_AT_byte_size) || 0,
          kind: 'enum',
          enumerators,
          encoding: die.attrs.DW_AT_encoding,
        });
      }

      if (die.tag === 'DW_TAG_subroutine_type') {
        typeDefs.set(die.offset, {
          name: die.attrs.DW_AT_name || '',
          byteSize: parseInt(die.attrs.DW_AT_byte_size) || 0,
          kind: 'subroutine',
          typeOffset: die.attrs.DW_AT_type,
        });
      }

      if (die.tag === 'DW_TAG_typedef' && die.attrs.DW_AT_name) {
        typeDefs.set(die.offset, {
          name: die.attrs.DW_AT_name,
          byteSize: 0,
          kind: 'typedef',
          typeOffset: die.attrs.DW_AT_type,
        });
      }

      if (die.tag === 'DW_TAG_base_type' && die.attrs.DW_AT_name) {
        typeDefs.set(die.offset, {
          name: die.attrs.DW_AT_name,
          byteSize: parseInt(die.attrs.DW_AT_byte_size) || 0,
          kind: 'base',
          encoding: die.attrs.DW_AT_encoding,
        });
      }

      if (die.tag === 'DW_TAG_pointer_type') {
        typeDefs.set(die.offset, {
          name: '',
          byteSize: parseInt(die.attrs.DW_AT_byte_size) || 4,
          kind: 'pointer',
          typeOffset: die.attrs.DW_AT_type,
        });
      }

      if (die.tag === 'DW_TAG_const_type' || die.tag === 'DW_TAG_volatile_type' || die.tag === 'DW_TAG_restrict_type') {
        typeDefs.set(die.offset, {
          name: '',
          byteSize: 0,
          kind: die.tag === 'DW_TAG_const_type' ? 'const' : die.tag === 'DW_TAG_volatile_type' ? 'volatile' : 'restrict',
          typeOffset: die.attrs.DW_AT_type,
        });
      }

      if (die.tag === 'DW_TAG_array_type') {
        const constant=(value:unknown):number|null=>{
          if(typeof value!=='string' || !/^(?:0x[0-9a-f]+|\d+)$/i.test(value))return null;
          const n=Number(value);return Number.isSafeInteger(n) && n>=0?n:null;
        };
        const dimensions=die.children.filter((child:any)=>child.tag==='DW_TAG_subrange_type').map((child:any)=>{
          const lower=child.attrs.DW_AT_lower_bound===undefined?0:constant(child.attrs.DW_AT_lower_bound);
          const upper=constant(child.attrs.DW_AT_upper_bound),count=constant(child.attrs.DW_AT_count);
          // Only concrete zero-based C dimensions are addressable. Dynamic or
          // absent bounds stay empty instead of silently accepting an index.
          if(lower!==0)return 0;
          return count??(upper===null?0:Number.isSafeInteger(upper+1)?upper+1:0);
        });
        if(!dimensions.length || dimensions.length>16)dimensions.splice(0,dimensions.length,0);
        let element=die.attrs.DW_AT_type;
        // One GCC DIE can hold all subranges of T[10][16]. Represent each
        // dimension as a nested array, preserving ordinary planner/viewer paths.
        for(let i=dimensions.length-1;i>=0;i--) {
          const key=i===0?die.offset:`${die.offset}:dimension${i}`;
          typeDefs.set(key,{name:'',byteSize:0,kind:'array',typeOffset:element,arrayCount:dimensions[i]});
          element=key;
        }
      }
    }

    const sizeOf=(offset:string|undefined,seen:Set<string>):number=>{
      if(!offset || seen.has(offset) || seen.size>=64)return 0;
      const info=typeDefs.get(offset);if(!info)return 0;
      const next=new Set(seen);next.add(offset);
      if(['typedef','const','volatile','restrict'].includes(info.kind))return sizeOf(info.typeOffset,next);
      const size=info.kind==='array'?(info.arrayCount||0)*sizeOf(info.typeOffset,next):info.byteSize;
      return Number.isSafeInteger(size) && size>0 && size<=0xffffffff?size:0;
    };
    for(const [offset,info] of typeDefs)if(info.kind==='array')info.byteSize=sizeOf(offset,new Set());

    const framesOutput = await new Promise<string>((resolve) => {
      execFile(OBJDUMP_EXE, [
        '--dwarf=frames-interp', elfPath,
      ], {
        maxBuffer: 50 * 1024 * 1024,
        timeout: 30000,
        windowsHide: true,
      }, (error, framesStdout) => {
        if (error) { log.eval('readDwarfFrames error: ' + error); resolve(''); }
        else resolve(framesStdout);
      });
    });
    const localMetadata = parseDwarfLocalMetadata(stdout, framesOutput);
    diagParts.push(`locals=${localMetadata.localVariables?.length || 0}, cfaRows=${localMetadata.cfaRows?.length || 0}`);
    // Local variables with the same name must not overwrite the global's type.
    for (const variable of globals) varToType.set(variable.name, variable.typeOffset);
    return { varToType, typeDefs, globals, ...localMetadata, _diag: diagParts.join(' | ') };
  } catch (e: any) {
    diagParts.push(`ERROR: ${e.message}`);
  }

  return { varToType, typeDefs, _diag: diagParts.join(' | ') };
}

export function getStructTypeName(typeDefs: Map<string, DwarfTypeInfo>, offset: string): string {
  const info = typeDefs.get(offset);
  if (!info) return '';
  if (info.kind === 'typedef' && info.typeOffset) {
    const resolved = resolveType(info.typeOffset, typeDefs);
    return resolved?.name || info.name;
  }
  return info.name;
}

export interface LineMapping {
  file: string;
  line: number;
  address: number;
  isStatement: boolean;
}

export type LineMappingByFile = Map<string, Array<{ line: number; address: number; isStatement: boolean }>>;

export function parseDecodedLineMappings(stdout: string): LineMappingByFile {
  const map: LineMappingByFile = new Map();
  const hasStmtColumn = stdout.split('\n').some(line => /\bFile name\b/.test(line) && /\bStmt\b/.test(line));

  for (const lineStr of stdout.split('\n')) {
    const match = lineStr.match(/^\s*(\S+)\s+(\d+)\s+(0x[0-9a-fA-F]+|\d+)/);
    if (!match) continue;
    const fName = match[1];
    const lNum = parseInt(match[2], 10);
    if (isNaN(lNum)) continue;
    const addrStr = match[3];
    const addr = addrStr.startsWith('0x') || addrStr.startsWith('0X')
      ? parseInt(addrStr, 16)
      : parseInt(addrStr, 10);
    if (isNaN(addr)) continue;

    let entries = map.get(fName);
    if (!entries) {
      entries = [];
      map.set(fName, entries);
    }
    entries.push({ line: lNum, address: addr, isStatement: hasStmtColumn ? lineStr.trim().endsWith(' x') : true });
  }

  for (const entries of map.values()) {
    entries.sort((a, b) => a.line - b.line);
  }

  return map;
}

export function resolveMappedStatementAddress(map: LineMappingByFile, file: string, line: number): number | null {
  const fileName = file.split(/[/\\]/).pop() || file;

  const fNameMatch = (fName: string): boolean =>
    fName === fileName || fName === file || file.endsWith(fName);

  for (const [fName, entries] of map) {
    if (!fNameMatch(fName)) continue;
    const match = entries.find(entry => entry.line === line && entry.isStatement);
    if (match && match.address >= 0x08000000) return match.address;
  }

  return null;
}

export async function preloadLineMappings(elfPath: string): Promise<LineMappingByFile> {
  const map: LineMappingByFile = new Map();

  return new Promise((resolve) => {
    execFile(OBJDUMP_EXE, [
      '--dwarf=decodedline', elfPath,
    ], {
      maxBuffer: 50 * 1024 * 1024,
      timeout: 30000,
      windowsHide: true,
    }, (error, stdout) => {
      if (error) {
        log.eval('preloadLineMappings error: ' + error);
        resolve(map);
        return;
      }

      resolve(parseDecodedLineMappings(stdout));
    });
  });
}

export async function preloadAddressMappings(elfPath: string, addresses: number[]): Promise<Map<number, { file: string; line: number; func: string }>> {
  const map = new Map<number, { file: string; line: number; func: string }>();

  if (addresses.length === 0) return map;

  const addrArgs = addresses.map(a => `0x${a.toString(16).padStart(8, '0')}`);

  return new Promise((resolve) => {
    execFile(ADDR2LINE_EXE, [
      '-e', elfPath, '-f', ...addrArgs,
    ], {
      maxBuffer: 50 * 1024 * 1024,
      timeout: 30000,
      windowsHide: true,
    }, (error, stdout) => {
      if (error) {
        log.eval('preloadAddressMappings error: ' + error);
        resolve(map);
        return;
      }

      const lines = stdout.trim().split('\n');
      for (let i = 0; i < addresses.length && i * 2 + 1 < lines.length; i++) {
        const func = lines[i * 2].trim();
        const loc = lines[i * 2 + 1].trim();
        const match = loc.match(/^(.+):(\d+)/);
        if (func !== '??' && match) {
          map.set(addresses[i], { file: match[1], line: parseInt(match[2], 10), func });
        }
      }

      resolve(map);
    });
  });
}

export async function resolveLineToAddress(elfPath: string, file: string, line: number): Promise<number | null> {
  return new Promise((resolve) => {
    execFile(OBJDUMP_EXE, [
      '--dwarf=decodedline', elfPath,
    ], {
      maxBuffer: 50 * 1024 * 1024,
      timeout: 30000,
      windowsHide: true,
    }, (error, stdout) => {
      if (error) {
        log.eval('resolveLineToAddress error: ' + error);
        resolve(null);
        return;
      }

      const map = parseDecodedLineMappings(stdout);
      resolve(resolveMappedStatementAddress(map, file, line));
    });
  });
}

export async function resolveAddressToLine(elfPath: string, address: number): Promise<{ file: string; line: number; func: string } | null> {
  return new Promise((resolve) => {
    execFile(ADDR2LINE_EXE, [
      '-e', elfPath, '-f', `0x${address.toString(16).padStart(8, '0')}`,
    ], {
      maxBuffer: 50 * 1024 * 1024,
      timeout: 30000,
      windowsHide: true,
    }, (error, stdout) => {
      if (error) {
        log.eval('resolveAddressToLine error: ' + error);
        resolve(null);
        return;
      }

      const lines = stdout.trim().split('\n');
      if (lines.length < 2 || lines[0] === '??') {
        resolve(null);
        return;
      }
      const func = lines[0].trim();
      const loc = lines[1].trim();
      const match = loc.match(/^(.+):(\d+)/);
      if (match) {
        resolve({ file: match[1], line: parseInt(match[2], 10), func });
      } else {
        resolve({ file: '', line: 0, func });
      }
    });
  });
}
