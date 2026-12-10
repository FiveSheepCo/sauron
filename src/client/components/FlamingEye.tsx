import { useEffect, useRef, useState } from 'react'
import { FRAGMENT_SHADER, VERTEX_SHADER } from './flamingEyeShader.ts'
import type { HealthStatus } from './StatusIcon.tsx'
import './FlamingEye.css'

type Palette = {
    power: [number, number, number]
    gain: [number, number, number]
}

/**
 * The fire's colors per overall status, as each channel's (r, g, b) rise with heat: the
 * channel that rises first sets the hue. Outage is the classic red-orange fire.
 */
const PALETTES: Record<HealthStatus, Palette> = {
    up: { power: [2.1, 1.0, 3.2], gain: [1.0, 1.8, 0.75] },
    unconfirmed: { power: [1.35, 1.0, 3.8], gain: [1.45, 1.8, 0.55] },
    degraded: { power: [1.0, 1.3, 4.0], gain: [1.8, 1.4, 0.5] },
    down: { power: [1.0, 1.7, 4.0], gain: [1.8, 1.06, 0.55] },
    // Before anything is known: pale, smouldering fire.
    unknown: { power: [1.3, 1.4, 1.7], gain: [1.3, 1.25, 1.15] },
}

/** How quickly the fire takes on a new status's colors (seconds to get most of the way). */
const BLEND_SECONDS = 0.6

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

/** Time used for the single still frame shown when reduced motion is preferred. */
const STILL_FRAME_TIME = 14

/** Higher pixel ratios cost GPU time without a visible gain at this size. */
const MAX_PIXEL_RATIO = 2

function compile(gl: WebGLRenderingContext, type: number, source: string) {
    const shader = gl.createShader(type)
    if (!shader) throw new Error('Could not create shader')
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(shader) ?? 'Shader compile failed')
    }
    return shader
}

function createProgram(gl: WebGLRenderingContext) {
    const program = gl.createProgram()
    if (!program) throw new Error('Could not create program')
    gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER))
    gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER))
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(program) ?? 'Program link failed')
    }
    return program
}

/**
 * An eye made entirely of fire, with a slit pupil, rendered by a WebGL shader.
 * Purely decorative. It pauses while off-screen, shows a still frame when reduced motion is
 * preferred, and falls back to a static image without WebGL.
 */
export function FlamingEye({
    className,
    status = 'unknown',
}: {
    className?: string
    /** Overall status, which colors the fire. */
    status?: HealthStatus
}) {
    const canvasRef = useRef<HTMLCanvasElement>(null)
    const [failed, setFailed] = useState(false)
    // The colors the fire blends towards; read by the render loop.
    const target = useRef(PALETTES[status])
    // Redraws right away (and without blending) when nothing is animating.
    const redraw = useRef<(() => void) | null>(null)

    useEffect(() => {
        target.current = PALETTES[status]
        redraw.current?.()
    }, [status])

    useEffect(() => {
        const canvas = canvasRef.current
        if (!canvas) return

        const gl = canvas.getContext('webgl', {
            alpha: true,
            premultipliedAlpha: true,
            antialias: false,
            powerPreference: 'low-power',
        })
        if (!gl) {
            setFailed(true)
            return
        }

        let program: WebGLProgram
        try {
            program = createProgram(gl)
        } catch (error) {
            console.warn('Flaming eye disabled:', error)
            setFailed(true)
            return
        }

        // One triangle that covers the whole canvas.
        const buffer = gl.createBuffer()
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
        gl.bufferData(
            gl.ARRAY_BUFFER,
            new Float32Array([-1, -1, 3, -1, -1, 3]),
            gl.STATIC_DRAW,
        )
        const position = gl.getAttribLocation(program, 'aPosition')
        gl.enableVertexAttribArray(position)
        gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0)
        // biome-ignore lint/correctness/useHookAtTopLevel: WebGL method, not a React hook
        gl.useProgram(program)
        const resolution = gl.getUniformLocation(program, 'uResolution')
        const time = gl.getUniformLocation(program, 'uTime')
        const rampPower = gl.getUniformLocation(program, 'uRampPower')
        const rampGain = gl.getUniformLocation(program, 'uRampGain')
        // The colors being drawn, moving towards the target.
        const shown = {
            power: [...target.current.power],
            gain: [...target.current.gain],
        }
        let blendedAt = performance.now()
        const blend = (now: number, instantly: boolean) => {
            const k = instantly
                ? 1
                : 1 - Math.exp(-(now - blendedAt) / 1000 / BLEND_SECONDS)
            blendedAt = now
            for (const key of ['power', 'gain'] as const)
                for (let i = 0; i < 3; i++) {
                    const value = shown[key][i] ?? 0
                    shown[key][i] =
                        value + ((target.current[key][i] ?? 0) - value) * k
                }
        }

        const reducedMotion = window.matchMedia(REDUCED_MOTION_QUERY)
        const start = performance.now()
        let frame = 0
        let visible = true

        const draw = (seconds: number) => {
            gl.viewport(0, 0, canvas.width, canvas.height)
            gl.uniform2f(resolution, canvas.width, canvas.height)
            gl.uniform1f(time, seconds)
            gl.uniform3fv(rampPower, shown.power)
            gl.uniform3fv(rampGain, shown.gain)
            gl.drawArrays(gl.TRIANGLES, 0, 3)
        }

        const loop = (now: number) => {
            blend(now, false)
            draw((now - start) / 1000)
            frame = requestAnimationFrame(loop)
        }

        const update = () => {
            cancelAnimationFrame(frame)
            if (reducedMotion.matches) {
                blend(performance.now(), true)
                draw(STILL_FRAME_TIME)
            } else if (visible) {
                frame = requestAnimationFrame(loop)
            }
        }

        const resize = () => {
            const ratio = Math.min(
                window.devicePixelRatio || 1,
                MAX_PIXEL_RATIO,
            )
            const width = Math.round(canvas.clientWidth * ratio)
            const height = Math.round(canvas.clientHeight * ratio)
            if (canvas.width !== width || canvas.height !== height) {
                canvas.width = width
                canvas.height = height
                update()
            }
        }

        const resizeObserver = new ResizeObserver(resize)
        resizeObserver.observe(canvas)
        const intersectionObserver = new IntersectionObserver(([entry]) => {
            visible = entry?.isIntersecting ?? true
            update()
        })
        intersectionObserver.observe(canvas)
        reducedMotion.addEventListener('change', update)

        resize()
        update()
        // While the loop runs it blends on its own; otherwise show the new colors at once.
        redraw.current = () => {
            if (reducedMotion.matches || !visible) {
                blend(performance.now(), true)
                draw(reducedMotion.matches ? STILL_FRAME_TIME : 0)
            }
        }

        return () => {
            cancelAnimationFrame(frame)
            redraw.current = null
            resizeObserver.disconnect()
            intersectionObserver.disconnect()
            reducedMotion.removeEventListener('change', update)
            gl.deleteBuffer(buffer)
            gl.deleteProgram(program)
        }
    }, [])

    const classes = ['flaming-eye', className].filter(Boolean).join(' ')

    if (failed) {
        return <img className={classes} src="/favicon.svg" alt="" />
    }
    // biome-ignore lint/a11y/noAriaHiddenOnFocusable: a canvas is not focusable; this one is decorative
    return <canvas ref={canvasRef} className={classes} aria-hidden="true" />
}
