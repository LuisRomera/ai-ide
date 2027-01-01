import { api, call, TermInfo } from '../api';
import { copy } from '../dom';
import { Row as LiveRow, Trouble, trouble } from '../live/common';
import { command, guided as withGuide, Remedy, troubleBox } from '../live/remedy';
import type { Feed } from '../live/table';
import { adopt } from '../terminal';
import { $t, locale } from '../i18n';

export interface Engine { context: string; host: string; current: boolean; description: string; read_only: boolean }
export interface Engines { docker: boolean; contexts: Engine[] }
export interface More { state?: string; open?: string[]; project?: string; service?: string; files?: string[]; running?: boolean; id?: string; size?: number; fixed?: boolean }
export type Row = LiveRow<More>;

export const idOf = (e: Engine) => `docker:${e.context}`;
/** Of the machine where the IDE runs. */
export const isLocal = (e: Engine) => !/^(ssh|tcp|https?):/.test(e.host);
export const titleOf = (e: Engine) => (e.context === 'default' ? 'Esta máquina' : e.context);
/** Where its open ports are, seen from the IDE. */
export const hostOf = (e: Engine) => (isLocal(e) ? 'localhost' : /^\w+:\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^:/]+)/.exec(e.host)?.[1] ?? 'localhost');

export async function ask<T = string>(op: string, args: object = {}): Promise<T> {
  try { return await call<T>('POST', '/api/docker', { op, ...args }); } catch (e) { throw trouble((e as Error).message); }
}
export const about = <T = string>(e: Engine, op: string, args: object = {}) => ask<T>(op, { context: e.context, ...args });

export async function newTerminal(e: Engine, title: string, what: string, args: object = {}): Promise<TermInfo> {
  return api.newTerm({ ...await about<{ argv?: string[]; env?: Record<string, string> }>(e, 'terminal', { what, ...args }), title });
}
export const inTerminal = async (e: Engine, title: string, what: string, args: object = {}) => adopt(await newTerminal(e, title, what, args));

const remedy = (e?: Engine) => (t: Trouble): Remedy | null => {
  switch (t.code) {
    case 'missing-docker': return { text: 'Hace falta Docker en la máquina donde se ejecuta el IDE: Docker Desktop en Windows y Mac, o Docker Engine en Linux. Para usar solo el de otra máquina basta con el programa docker.', label: 'Copiar la dirección de sus instrucciones', run: async () => { await copy('https://docs.docker.com/get-docker/'); return false; } };
    case 'permission': return { text: 'Tu usuario no puede usar Docker. Añádelo al grupo docker con «sudo usermod -aG docker $USER», cierra la sesión de esa máquina, vuelve a entrar y arranca otra vez el IDE. Quien está en ese grupo puede hacer lo mismo que el administrador.', label: 'Copiar la orden', run: async () => { await copy('sudo usermod -aG docker $USER'); return false; } };
    case 'ssh': return e ? { text: 'La otra máquina no deja entrar por SSH. Hace falta una clave de SSH sin contraseña, o que la tenga ssh-agent. Si es la primera vez que conectas, en el terminal podrás aceptar su huella.', label: 'Probar en un terminal', run: async () => (await inTerminal(e, `Entrar en ${e.context}`, 'sign_in')) === 0 } : null;
    case 'login': return { text: 'El registro de imágenes pide que inicies sesión.', label: 'Iniciar sesión', run: e ? async () => (await inTerminal(e, 'Entrar en el registro', 'login')) === 0 : command('Entrar en el registro', 'docker login') };
    case 'compose': return { text: 'A este Docker le falta Compose. En Linux es el paquete docker-compose-plugin.' };
    case 'unreachable': return { text: e && !isLocal(e) ? `No se llega a ${hostOf(e)}. Comprueba que esté encendida y que Docker esté en marcha allí.` : 'Docker no responde. Arranca Docker Desktop, o en Linux «sudo systemctl start docker».' };
    default: return null;
  }
};
export const troubleView = (err: Error, retry: () => unknown, e?: Engine) => troubleBox(err, remedy(e), retry);
export const guided = <T>(work: () => Promise<T>, e?: Engine) => withGuide(work, remedy(e));

export const KINDS: [string, string, string][] = [['containers', 'Contenedores', 'server'], ['compose', 'Proyectos de Compose', 'queue'], ['images', 'Imágenes', 'table'], ['volumes', 'Volúmenes', 'database'], ['networks', 'Redes', 'usages']];
export const kindName = (id: string) => KINDS.find((k) => k[0] === id)?.[1] ?? id;
export const ONE: Record<string, string> = { containers: 'contenedor', compose: 'proyecto', images: 'imagen', volumes: 'volumen', networks: $t('red') };

export const feed = (e: Engine): Feed => ({
  open: ({ kind, filter = '' }) => api.socket('/ws/docker/watch', { context: e.context, kind, filter }),
  usage: ({ kind }) => (kind === 'containers' ? about(e, 'metrics') : null),
  cpu: (n) => `${n.toLocaleString(locale, { maximumFractionDigits: 1 })} %`,
  trouble: (err, retry) => troubleView(err, retry, e),
});
