/**
 * 简单输入渲染器：Choice、TextInput、NumberInput、DateInput。
 *
 * 绑定路径本身就是一个可写字段。控件从获准切片取值，改动经 emit 发编辑意图；本人不可写（writable 为
 * none 或 ai）时由外壳改调只读回退，地址不在全视图本人可写清单里时也按只读展示。
 */
import type { ReactElement, ReactNode } from 'react';
import { isPlainObject, type AddressSlice, type DeepReadonly, type RendererContext, type RendererDefinition } from '../catalog.js';
import {
  ChoiceControl,
  DateControl,
  EditSpan,
  FieldFrame,
  NumberControl,
  ReadonlyField,
  TextControl,
  choiceText,
  fieldValue,
  isCount,
  isNumber,
  isPointer,
  isText,
  optionalFlag,
  optionalPick,
  optionalText,
  readIssues,
  readOptions,
  readStatus,
  resetField,
  textOf,
  useFieldBridge,
  issuesOf,
  type ControlSlot,
  type FieldBridge,
  type Option,
  type Props,
} from './shared.js';

const INPUT_MODES = ['text', 'email', 'url', 'tel', 'search'] as const;
type InputMode = (typeof INPUT_MODES)[number];

function addressOf(ctx: RendererContext): AddressSlice | undefined {
  const slice = ctx.state.data;
  return slice.kind === 'value' ? slice.address : undefined;
}

const labelOf = (props: Props): string => (isText(props.label) && props.label !== '' ? props.label : '未命名字段');

const hintOf = (props: Props): string | undefined => (isText(props.description) && props.description !== '' ? props.description : undefined);

/** 简单输入共有的声明校验：绑定是受限指针，说明、问题清单与展示状态形状正确。 */
function acceptCommon(props: Props): boolean {
  return (
    isPointer(props.bind) &&
    optionalText(props.description) &&
    readIssues(props.issues) !== null &&
    (props.status === undefined || readStatus(props.status) !== undefined) &&
    optionalFlag(props.required) &&
    optionalFlag(props.inline)
  );
}

/** 多选：声明属性 multi，或 UI Schema 的 options.multi。 */
function multiOf(props: Props): boolean {
  const uiSchema = isPlainObject(props.uiSchema) ? props.uiSchema : {};
  const options = isPlainObject(uiSchema['options']) ? uiSchema['options'] : {};
  return props.multi === true || options['multi'] === true;
}

function optionsOf(props: Props): readonly Option[] {
  return readOptions(props.options) ?? [];
}

/** 区间声明属性：是范围内的整数才采用。 */
function countOf(value: unknown, min: number, max: number): number | undefined {
  return isCount(value, min, max) ? value : undefined;
}

// ---------- 装配 ----------

/** 简单输入交给控件的入参。 */
interface SimpleControl {
  readonly field: FieldBridge;
  readonly id: string;
  readonly labelId: string;
  readonly slot: ControlSlot;
}

interface SimpleFieldProps {
  readonly props: Props;
  readonly ctx: RendererContext;
  readonly className: string;
  readonly address: AddressSlice;
  readonly grouped: boolean;
  readonly readonlyText: (value: DeepReadonly) => string;
  readonly control: (parts: SimpleControl) => ReactNode;
}

/** 简单输入的外框：本人可写时给出控件，否则按只读展示。 */
function SimpleField({ props, ctx, className, address, grouped, readonlyText, control }: SimpleFieldProps): ReactElement {
  const field = useFieldBridge(ctx.surfaceId, address.path, ctx.emit, ctx.announce, fieldValue(address));
  const id = `${ctx.idPrefix}-input`;
  const label = labelOf(props);
  const status = readStatus(props.status);
  const hint = hintOf(props);
  if (!address.writable) {
    return <ReadonlyField className={className} path={address.path} label={label} text={readonlyText(fieldValue(address))} hint={hint} status={status} />;
  }
  return (
    <FieldFrame
      className={className}
      id={id}
      labelId={`${ctx.idPrefix}-label`}
      label={label}
      path={address.path}
      required={props.required === true}
      hint={hint}
      issues={issuesOf(readIssues(props.issues) ?? [], field)}
      edited={field.edited}
      unsaved={field.refused !== undefined}
      onReset={() => resetField(field)}
      status={status}
      grouped={grouped}
    >
      {(slot) => control({ field, id, labelId: `${ctx.idPrefix}-label`, slot })}
    </FieldFrame>
  );
}

interface InputSpec {
  readonly type: 'Choice' | 'TextInput' | 'NumberInput' | 'DateInput';
  readonly className: string;
  readonly validate: (props: Props) => boolean;
  /** 控件自带文字标签（单选、可编辑文本）；可以随声明属性变化。 */
  readonly grouped: boolean | ((props: Props) => boolean);
  readonly readonlyText: (props: Props, value: DeepReadonly) => string;
  readonly control: (parts: SimpleControl, props: Props, address: AddressSlice) => ReactNode;
}

/** 四个简单输入共有的装配：按绑定取切片，本人可写给控件，否则只读展示。 */
function simpleInput(spec: InputSpec): RendererDefinition {
  const readonly = (props: Props, ctx: RendererContext): ReactElement => {
    const address = addressOf(ctx);
    return (
      <ReadonlyField
        className={spec.className}
        path={address?.path ?? ''}
        label={labelOf(props)}
        text={address === undefined ? '' : spec.readonlyText(props, fieldValue(address))}
        hint={hintOf(props)}
        status={readStatus(props.status)}
      />
    );
  };
  return {
    type: spec.type,
    version: '1.0.0',
    validateProps: spec.validate,
    render: (props, ctx) => {
      const address = addressOf(ctx);
      return address === undefined ? (
        readonly(props, ctx)
      ) : (
        <SimpleField
          props={props}
          ctx={ctx}
          className={spec.className}
          address={address}
          grouped={typeof spec.grouped === 'function' ? spec.grouped(props) : spec.grouped}
          readonlyText={(value) => spec.readonlyText(props, value)}
          control={(parts) => spec.control(parts, props, address)}
        />
      );
    },
    readonlyFallback: readonly,
  };
}

// ---------- Choice ----------

const choiceTextOf = (props: Props, value: DeepReadonly): string => choiceText(optionsOf(props), multiOf(props), value);

export const CHOICE: RendererDefinition = simpleInput({
  type: 'Choice',
  className: 'iui-choice',
  grouped: true,
  validate: (props) =>
    acceptCommon(props) &&
    readOptions(props.options) !== null &&
    optionalFlag(props.multi) &&
    optionalPick(props.display, ['radio', 'select']),
  readonlyText: choiceTextOf,
  control: ({ field, labelId, slot }, props, address) => (
    <ChoiceControl
      field={field}
      labelId={labelId}
      slot={slot}
      value={fieldValue(address)}
      options={optionsOf(props)}
      multi={multiOf(props)}
      inline={props.inline === true}
      display={props.display === 'select' ? 'select' : 'radio'}
    />
  ),
});

// ---------- TextInput ----------

const textOfValue = (_props: Props, value: DeepReadonly): string => textOf(value);

export const TEXT_INPUT: RendererDefinition = simpleInput({
  type: 'TextInput',
  className: 'iui-text-input',
  grouped: false,
  validate: (props) =>
    acceptCommon(props) &&
    optionalText(props.placeholder) &&
    (props.maxLength === undefined || isCount(props.maxLength, 1, 10000)) &&
    (props.minLength === undefined || isCount(props.minLength, 0, 10000)) &&
    optionalFlag(props.multiline) &&
    (props.rows === undefined || isCount(props.rows, 2, 20)) &&
    optionalPick(props.inputMode, INPUT_MODES),
  readonlyText: textOfValue,
  control: ({ field, id, slot }, props, address) => (
    <div className="iui-field__value">
      <TextControl
        field={field}
        id={id}
        slot={slot}
        value={fieldValue(address)}
        required={props.required === true}
        placeholder={isText(props.placeholder) ? props.placeholder : undefined}
        maxLength={countOf(props.maxLength, 1, 10000)}
        minLength={countOf(props.minLength, 0, 10000)}
        inputMode={isText(props.inputMode) && (INPUT_MODES as readonly string[]).includes(props.inputMode) ? (props.inputMode as InputMode) : undefined}
        multiline={props.multiline === true}
        rows={countOf(props.rows, 2, 20)}
      />
    </div>
  ),
});

// ---------- NumberInput ----------

const numberTextOf = (_props: Props, value: DeepReadonly): string => (isNumber(value) ? String(value) : textOf(value));

export const NUMBER_INPUT: RendererDefinition = simpleInput({
  type: 'NumberInput',
  className: 'iui-number-input',
  grouped: false,
  validate: (props) =>
    acceptCommon(props) &&
    (props.min === undefined || isNumber(props.min)) &&
    (props.max === undefined || isNumber(props.max)) &&
    (props.step === undefined || (isNumber(props.step) && props.step > 0)) &&
    optionalFlag(props.integer) &&
    optionalText(props.unit),
  readonlyText: numberTextOf,
  control: ({ field, id, slot }, props, address) => (
    <div className="iui-field__value">
      <NumberControl
        field={field}
        id={id}
        slot={slot}
        value={fieldValue(address)}
        required={props.required === true}
        min={isNumber(props.min) ? props.min : undefined}
        max={isNumber(props.max) ? props.max : undefined}
        step={isNumber(props.step) ? props.step : undefined}
        integer={props.integer === true}
        unit={isText(props.unit) ? props.unit : undefined}
      />
    </div>
  ),
});

// ---------- DateInput ----------

export const DATE_INPUT: RendererDefinition = simpleInput({
  type: 'DateInput',
  className: 'iui-date-input',
  grouped: (props) => props.format === 'date-time',
  validate: (props) => acceptCommon(props) && optionalPick(props.format, ['date', 'date-time']) && optionalText(props.min) && optionalText(props.max),
  readonlyText: textOfValue,
  control: ({ field, id, labelId, slot }, props, address) =>
    // 日期时间用可编辑文本：原生控件给不出秒与时区，原样写回完整偏移，由协议判定格式。
    props.format === 'date-time' ? (
      <EditSpan
        field={field}
        id={id}
        labelId={labelId}
        slot={slot}
        value={fieldValue(address)}
        required={props.required === true}
        placeholder="YYYY-MM-DDTHH:mm:ss±HH:mm"
        multiline={false}
        list={false}
      />
    ) : (
      <div className="iui-field__value">
        <DateControl
          field={field}
          id={id}
          slot={slot}
          value={fieldValue(address)}
          required={props.required === true}
          min={isText(props.min) ? props.min : undefined}
          max={isText(props.max) ? props.max : undefined}
        />
      </div>
    ),
});

export const INPUTS: readonly RendererDefinition[] = [CHOICE, TEXT_INPUT, NUMBER_INPUT, DATE_INPUT];
