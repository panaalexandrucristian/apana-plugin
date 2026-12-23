class Repo {
    fun load(): Int {
        return 1
    }

    class Inner {
        fun load() = 2
        fun load(value: Int) = value
    }

    companion object {
        fun create() = Repo()
    }
}
