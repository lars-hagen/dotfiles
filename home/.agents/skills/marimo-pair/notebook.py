import marimo

__generated_with = "0.23.14"
app = marimo.App(width="medium")


@app.cell
def _():
    import marimo as mo

    return (mo,)


@app.cell
def _(mo):
    number = mo.ui.slider(1, 10, value=5, label="Choose a number")
    number
    return (number,)


@app.cell
def _(mo, number):
    mo.md(f"""
    The square of **{number.value}** is **{number.value ** 2}**.
    """)
    return


if __name__ == "__main__":
    app.run()
