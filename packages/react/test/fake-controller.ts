/**
 * 内存假控制器：与 @iui/core 的 SurfaceController 同一接口，只在内存里保存快照与状态。
 *
 * 真实控制器带私有字段，测试替身无法直接实现它，只能经 unknown 断言；断言之后外壳只应读取
 * snapshot、revoked、unsaved、inFlight、validationFresh、conflict、generation，并调用 closeView、
 * subscribe。其余成员按真实接口的签名占位，访问即抛错：外壳只在渲染器发出对应意图时才经 emit 调到它们，
 * 越过这份清单的访问在用例里立刻暴露。
 * 图鉴经 Vite 别名引入同一份文件；这里只做类型引用，运行时不加载 @iui/core。
 */
import type { ConflictState, SurfaceController } from '@iui/core';
import type { Change, Issue, SurfaceSnapshot } from '@iui/protocol';

type Real = SurfaceController;
/** 本轮用到的成员。 */
type Used = 'snapshot' | 'data' | 'revoked' | 'unsaved' | 'inFlight' | 'issues' | 'validationFresh' | 'conflict' | 'generation' | 'closeView' | 'subscribe' | 'dispose';
/** 其余成员：签名取自真实接口，接口变化时这里的类型随之变化。 */
type Rest = Exclude<keyof Real, Used>;
/** 成员类型：方法取返回值，属性取自身。 */
type ValueOf<K extends keyof Real> = Real[K] extends (...args: never[]) => unknown ? ReturnType<Real[K]> : Real[K];

/** 假控制器的可变状态；未给出的项取「已保存、预检新鲜、无冲突」的初始值。 */
export interface FakeFlags {
  revoked: boolean;
  unsaved: boolean;
  inFlight: Change[] | null;
  issues: readonly Issue[];
  validationFresh: boolean;
  conflict: ConflictState | null;
}

function unused(member: Rest): never {
  throw new Error(`FakeSurfaceController 未实现 ${member}`);
}

export class FakeSurfaceController {
  private current: SurfaceSnapshot;
  private flags: FakeFlags;
  private readonly listeners = new Set<() => void>();
  /** closeView() 的调用次数。 */
  closeViewCalls = 0;
  private editGeneration = 0;

  constructor(snapshot: SurfaceSnapshot, flags: Partial<FakeFlags> = {}) {
    this.current = snapshot;
    this.flags = {
      revoked: false,
      unsaved: false,
      inFlight: null,
      issues: [],
      validationFresh: true,
      conflict: null,
      ...flags,
    };
  }

  get snapshot(): Real['snapshot'] {
    return this.current;
  }

  get data(): Real['data'] {
    return this.current.data;
  }

  get revoked(): Real['revoked'] {
    return this.flags.revoked;
  }

  get unsaved(): Real['unsaved'] {
    return this.flags.unsaved;
  }

  get inFlight(): Real['inFlight'] {
    return this.flags.inFlight;
  }

  get issues(): Real['issues'] {
    return this.flags.issues;
  }

  get validationFresh(): Real['validationFresh'] {
    return this.flags.validationFresh;
  }

  /** 本地编辑代次：每次 update 加一，与真实控制器的「每次本地变化加一」同向。 */
  get generation(): Real['generation'] {
    return this.editGeneration;
  }

  get conflict(): Real['conflict'] {
    return this.flags.conflict;
  }

  closeView(): void {
    this.closeViewCalls += 1;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.listeners.clear();
  }

  /** 当前订阅数。 */
  get listenerCount(): number {
    return this.listeners.size;
  }

  /** 用例入口：更新快照或状态，并像真实控制器一样通知订阅者。 */
  update(patch: Partial<FakeFlags> & { snapshot?: SurfaceSnapshot }): void {
    const { snapshot, ...flags } = patch;
    if (snapshot !== undefined) {
      this.current = snapshot;
    }
    this.flags = { ...this.flags, ...flags };
    this.editGeneration += 1;
    for (const listener of this.listeners) {
      listener();
    }
  }

  get surfaceId(): ValueOf<'surfaceId'> {
    return unused('surfaceId');
  }

  get pending(): ValueOf<'pending'> {
    return unused('pending');
  }

  get canSubmit(): ValueOf<'canSubmit'> {
    return unused('canSubmit');
  }

  get editedCount(): ValueOf<'editedCount'> {
    return unused('editedCount');
  }

  get composing(): ValueOf<'composing'> {
    return unused('composing');
  }

  get composingText(): ValueOf<'composingText'> {
    return unused('composingText');
  }

  get humanTouched(): ValueOf<'humanTouched'> {
    return unused('humanTouched');
  }

  edit(): ValueOf<'edit'> {
    return unused('edit');
  }

  reset(): ValueOf<'reset'> {
    return unused('reset');
  }

  requestResetAll(): ValueOf<'requestResetAll'> {
    return unused('requestResetAll');
  }

  confirmResetAll(): ValueOf<'confirmResetAll'> {
    return unused('confirmResetAll');
  }

  beginComposition(): ValueOf<'beginComposition'> {
    return unused('beginComposition');
  }

  updateComposition(): ValueOf<'updateComposition'> {
    return unused('updateComposition');
  }

  endComposition(): ValueOf<'endComposition'> {
    return unused('endComposition');
  }

  blur(): ValueOf<'blur'> {
    return unused('blur');
  }

  flush(): ValueOf<'flush'> {
    return unused('flush');
  }

  applyRemote(): ValueOf<'applyRemote'> {
    return unused('applyRemote');
  }

  resolveConflict(): ValueOf<'resolveConflict'> {
    return unused('resolveConflict');
  }
}

/**
 * 编译期核对，不产生运行时代码：真实接口的每个公开成员在假控制器上都有同名实现；
 * 接口新增成员而这里没有补占位时，true 不再可赋值，类型检查即报错。
 */
export declare const coversController: Exclude<keyof Real, keyof FakeSurfaceController> extends never ? true : never;

/** 以真实控制器的类型交出假控制器；断言只发生在这一处。 */
export function asController(fake: FakeSurfaceController): SurfaceController {
  return fake as unknown as SurfaceController;
}

/** 直接交出可直接交给 SurfaceView 的假控制器。 */
export function fakeController(snapshot: SurfaceSnapshot, flags: Partial<FakeFlags> = {}): SurfaceController {
  return asController(new FakeSurfaceController(snapshot, flags));
}
